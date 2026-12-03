import pino from "pino";
import { access, mkdir, chmod } from "node:fs/promises";
import makeWASocket, {
  DisconnectReason, generateMessageIDV2, useMultiFileAuthState,
  type AnyMessageContent, type BaileysEventMap, type SocketConfig, type WASocket, type WAMessage,
} from "@whiskeysockets/baileys";
import { WhatsAppLedger } from "./ledger.js";
import type { IncomingMediaResult, PreparedWhatsAppFile } from "./media.js";

export type WhatsAppTurnInput = {
  ownerText: string; context?: string; filePath?: string; warnings?: string[];
  image?: IncomingMediaResult["image"]; mimeType?: string; media?: IncomingMediaResult;
};
export type WhatsAppBridgeOptions = {
  onTurn: (input: WhatsAppTurnInput) => Promise<string>;
  onConfirm?: (id: string) => Promise<string>;
  onReset?: () => void;
  onHealth?: () => Promise<string>;
  onRestart?: () => void;
  onSelfConfirm?: (receivedAt: number) => Promise<string>;
  onDeny?: (receivedAt: number) => string | Promise<string>;
  onStatus?: () => Promise<string>;
  onScreen?: () => Promise<string>;
  onDisconnected?: () => void;
  log?: (message: string) => void;
  /** Only the explicit terminal pairing CLI may enable this. */
  interactive?: boolean;
};
export type WhatsAppBridgeSettings = {
  jid: string; authDir: string; ledgerPath: string; mediaDir: string; queueLimit?: number;
};
/** Test seams use temporary directories and entirely mocked sockets; no account required. */
export type WhatsAppBridgeDependencies = {
  settings?: WhatsAppBridgeSettings;
  makeSocket?: typeof makeWASocket;
  useAuth?: typeof useMultiFileAuthState;
  incomingMedia?: (message: WAMessage, sock: WASocket) => Promise<IncomingMediaResult | null>;
  prepareMedia?: (args: { filePath: string; caption?: string }, deps: {
    sock: Pick<WASocket, "sendMessage">; jid: string; agentSentIds: Set<string>; mediaDir: string;
  }) => Promise<PreparedWhatsAppFile>;
  reconnectDelay?: (attempt: number) => number;
  sendTimeoutMs?: number;
};

// Never pass SDK logging to application logs: SDK logs contain session keys, QR,
// message bodies and account identifiers. Only fixed operational messages below.
const silentLogger = pino({ level: "silent" });
const CONFIRM = /^confirm send ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const RESET = /^\/?reset(?: conversation| chat)?[.!]?$/i;
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const MAX_TEXT = 32_000;
const MAX_QUEUE = 32;
const MAX_RECONNECTS = 5;

/** Strict PN/LID normalization, not Baileys' same-user comparison (which can
 * equate different address domains). Incoming remoteJidAlt never grants trust. */
export function normalizeOwnerJid(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const match = /^([1-9][0-9]{5,23})(?::[0-9]{1,5})?@(s\.whatsapp\.net|lid)$/.exec(value);
  return match ? `${match[1]}@${match[2]}` : undefined;
}

/** Only supported user payloads. Edits, protocol/history, reactions, group
 * status, view-once and opaque interactive payloads never become instructions. */
function userPayload(message: WAMessage): WAMessage["message"] | undefined {
  let content = message.message;
  for (let depth = 0; content && depth < 4; depth++) {
    const keys = Object.keys(content).filter((key) => (content as Record<string, unknown>)[key] != null);
    if (keys.some((key) => !["conversation", "extendedTextMessage", "imageMessage", "videoMessage",
      "audioMessage", "documentMessage", "stickerMessage", "ephemeralMessage", "documentWithCaptionMessage",
      "messageContextInfo"].includes(key))) return;
    const inner = content.ephemeralMessage ?? content.documentWithCaptionMessage;
    if (inner) { content = inner.message; continue; }
    const payloadKeys = keys.filter((key) => key !== "messageContextInfo");
    if (payloadKeys.length !== 1) return;
    return content;
  }
}

export function createWhatsAppBridge(options: WhatsAppBridgeOptions, deps: WhatsAppBridgeDependencies = {}) {
  const log = (text: string): void => { try { options.log?.(text); } catch {} };
  const agentSentIds = new Set<string>();
  let settings: WhatsAppBridgeSettings;
  let owner: string;
  let aliases = new Set<string>();
  let ledger: WhatsAppLedger | undefined;
  let sock: WASocket | undefined;
  let ready = false;
  let running = false;
  let startTask: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let generation = 0;
  let lifecycle = 0;
  const preparedFiles = new Set<PreparedWhatsAppFile>();
  let reconnects = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let failure: string | undefined;
  let detach: (() => void) | undefined;
  let incomingTail = Promise.resolve();
  let sendTail = Promise.resolve();
  let authTail = Promise.resolve();
  let pending = 0;
  const queuedIds = new Set<string>();
  let pendingSends = 0;
  let sendAttempts: number[] = [];
  let restartRequested = false;
  function disconnected(): void { try { options.onDisconnected?.(); } catch { log("WhatsApp approval cleanup failed."); } }

  function refreshIds(): void {
    if (!ledger) return;
    const retained = new Set(ledger.outboundIds());
    for (const id of agentSentIds) if (!retained.has(id)) agentSentIds.delete(id);
    for (const id of retained) agentSentIds.add(id);
  }
  function releasePrepared(): void {
    for (const prepared of [...preparedFiles]) { try { prepared.release(); } catch {} }
    preparedFiles.clear();
  }
  function fail(message: string): void {
    failure = message;
    ++lifecycle;
    releasePrepared();
    disconnected();
    ready = false;
    running = false;
    ++generation;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    detach?.(); detach = undefined;
    const active = sock; sock = undefined;
    void active?.end(undefined).catch(() => {});
    log(message);
  }
  async function trustedAliases(active: WASocket): Promise<Set<string>> {
    const user = active.user;
    const self = normalizeOwnerJid(user?.id);
    if (!self) throw new Error("WhatsApp account identity unavailable");
    if (!owner && options.interactive) owner = self;
    const trusted = new Set([self]);
    // These fields are from the authenticated account, NOT received messages.
    for (const value of [user?.lid, user?.phoneNumber]) {
      const normalized = normalizeOwnerJid(value);
      if (normalized) trusted.add(normalized);
    }
    const mapping = active.signalRepository?.lidMapping;
    const opposite = self.endsWith("@lid")
      ? await mapping?.getPNForLID(self) : await mapping?.getLIDForPN(self);
    const equivalent = normalizeOwnerJid(opposite);
    if (equivalent) trusted.add(equivalent);
    if (!trusted.has(owner)) throw new Error("MY_WHATSAPP_JID does not match the authenticated WhatsApp account");
    return trusted;
  }
  async function timed<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("WhatsApp operation timed out; outcome may be ambiguous")), ms);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** Every outgoing action, including media, crosses this fixed-recipient lane.
   * Reserve SDK messageId durably BEFORE sendMessage can emit any echo.
   * Do not retry uncertain sends: a timeout closes this socket before another send.
   * Explicit linkPreview:null prevents arbitrary public URL fetches by Baileys.
   */
  const transport: Pick<WASocket, "sendMessage"> = {
    sendMessage: (jid, content, sendOptions) => {
      if (normalizeOwnerJid(jid) !== owner) return Promise.reject(new Error("WhatsApp recipient must be the configured owner"));
      if (pendingSends >= MAX_QUEUE) return Promise.reject(new Error("WhatsApp send queue is full"));
      ++pendingSends;
      const task = sendTail.then(async () => {
        if (!running || !ready || !sock || !ledger) throw new Error("WhatsApp bridge is not connected");
        const now = Date.now();
        sendAttempts = sendAttempts.filter((time) => now - time < 60 * 60_000);
        if (sendAttempts.length >= 60) throw new Error("WhatsApp loop safeguard: maximum 60 sends per hour");
        sendAttempts.push(now);
        const active = sock;
        const token = generation;
        const id = generateMessageIDV2(active.user?.id);
        if (!ledger.claim(id, "outbound")) throw new Error("WhatsApp transport ID collision");
        agentSentIds.add(id);
        refreshIds();
        const outgoing: AnyMessageContent = "text" in content ? { ...content, linkPreview: null } : content;
        try {
          const result = await timed(active.sendMessage(owner, outgoing, {
            ...sendOptions, messageId: id,
          }), deps.sendTimeoutMs ?? 60_000);
          if (!result?.key.id) throw new Error("WhatsApp send returned no message ID");
          if (result.key.id !== id) {
            // Defensive fallback for an SDK that stops honoring custom IDs.
            ledger.claim(result.key.id, "outbound"); agentSentIds.add(result.key.id);
            ledger.finish(result.key.id, "complete");
          }
          ledger.finish(id, "complete");
          return result;
        } catch (error) {
          ledger.finish(id, "ambiguous");
          if (running && generation === token) fail("WhatsApp send failed; delivery is ambiguous and will not be retried. Restart the bridge after checking WhatsApp.");
          // Do not propagate SDK error details (may contain paths, media URLs, JIDs).
          throw new Error("WhatsApp send outcome is ambiguous; it was not retried");
        }
      });
      sendTail = task.then(() => {}, () => {});
      return task.finally(() => { --pendingSends; });
    },
  };

  async function processMessage(message: WAMessage, active: WASocket, token: number, receivedAt: number): Promise<void> {
    const id = message.key.id!;
    // Let an in-flight send finish recording its returned ID before any echo
    // enters inference, even if a future SDK ignores the supplied messageId.
    await sendTail;
    if (!running || !ready || token !== generation || sock !== active || !ledger) return;
    if (agentSentIds.has(id)) return;
    try {
      const content = userPayload(message)!;
      const text = (content.conversation ?? content.extendedTextMessage?.text ?? "").trim();
      let reply: string;
      let restart = false;
      const direct = !content.extendedTextMessage?.contextInfo?.quotedMessage &&
        !content.extendedTextMessage?.contextInfo?.stanzaId && !content.messageContextInfo &&
        !!(content.conversation || content.extendedTextMessage);
      const confirmation = direct ? CONFIRM.exec(text) : null;
      if (direct && text === "/health") {
        reply = options.onHealth ? await options.onHealth() : "Health reporting is unavailable.";
      } else if (direct && text === "/status") {
        reply = options.onStatus ? await options.onStatus() : "WhatsApp self-chat is connected.";
      } else if (direct && text === "/screen") {
        reply = options.onScreen ? await options.onScreen() : "Computer screenshots are unavailable.";
      } else if (direct && text === "/clear") {
        options.onReset?.(); reply = "Active context cleared. Saved memory remains.";
      } else if (direct && text.toUpperCase() === "NO") {
        reply = options.onDeny ? await options.onDeny(receivedAt) : "No action is awaiting approval.";
      } else if (direct && text === "/restart") {
        if (restartRequested) reply = "Restart already requested.";
        else if (!options.onRestart) reply = "Restart is unavailable in this process.";
        else { restartRequested = true; restart = true; reply = "Restarting..."; }
      } else if (direct && text.toUpperCase() === "YES") {
        reply = options.onSelfConfirm ? await options.onSelfConfirm(receivedAt) : "No self-modification is awaiting approval.";
      } else if (confirmation) {
        reply = options.onConfirm ? await options.onConfirm(confirmation[1]) : "No pending WhatsApp action can be confirmed.";
      } else if (direct && RESET.test(text)) {
        options.onReset?.();
        reply = "Conversation reset.";
      } else {
        const isMedia = !!(content.imageMessage || content.videoMessage || content.audioMessage || content.documentMessage || content.stickerMessage);
        let media: IncomingMediaResult | null = null;
        if (isMedia) {
          media = deps.incomingMedia
            ? await deps.incomingMedia(message, active)
            : await (await import("./media.js")).handleIncomingMedia(message, { sock: active, logger: silentLogger, mediaDir: settings.mediaDir });
        }
        if (!running || !ready || token !== generation) { ledger.finish(id, "ambiguous"); return; }
        if (isMedia && !media) { ledger.finish(id, "dropped"); return; }
        reply = await options.onTurn(media ? {
          ...media, ownerText: media.ownerText, media,
        } : { ownerText: text });
      }
      if (running && ready && token === generation && typeof reply === "string" && reply.trim()) await sendMessage(reply);
      ledger.finish(id, "complete");
      if (restart) setImmediate(() => { try { options.onRestart?.(); } catch { log("Restart callback failed."); } });
    } catch {
      ledger?.finish(id, "ambiguous");
      log("WhatsApp turn failed; this message will not be inferred or sent again.");
    }
  }
  function onMessages(event: BaileysEventMap["messages.upsert"], active: WASocket, token: number): void {
    if (options.interactive || !running || !ready || token !== generation || event.type !== "notify" || event.requestId) return;
    for (const message of event.messages) {
      const key = message.key;
      const remote = normalizeOwnerJid(key?.remoteJid);
      // Only the owner's self-chat, authored by the owner on one of their devices.
      // fromMe is mandatory; remote alone must not authorize impersonation.
      if (!remote || !aliases.has(remote) || key.fromMe !== true || !key.id || !ID.test(key.id)) continue;
      if (key.participant && !aliases.has(normalizeOwnerJid(key.participant) ?? "")) continue;
      if (message.participant && !aliases.has(normalizeOwnerJid(message.participant) ?? "")) continue;
      if (agentSentIds.has(key.id) || queuedIds.has(key.id) || ledger?.has(key.id)) continue;
      const content = userPayload(message);
      if (!content) continue;
      const text = content.conversation ?? content.extendedTextMessage?.text ?? "";
      if (typeof text !== "string" || text.length > MAX_TEXT) continue;
      if (!text.trim() && !content.imageMessage && !content.videoMessage && !content.audioMessage && !content.documentMessage && !content.stickerMessage) continue;
      if (pending >= Math.min(settings.queueLimit ?? MAX_QUEUE, MAX_QUEUE)) {
        // Record overload rather than infer it later from a reconnect replay.
        if (ledger?.claim(key.id, "inbound")) ledger.finish(key.id, "dropped");
        log("WhatsApp inbound queue is full; message dropped without inference.");
        continue;
      }
      if (!ledger?.claim(key.id, "inbound")) continue;
      ++pending;
      queuedIds.add(key.id);
      const receivedAt = Date.now();
      incomingTail = incomingTail.then(() => processMessage(message, active, token, receivedAt))
        .catch(() => { log("WhatsApp inbound processing failed closed."); })
        .finally(() => { --pending; queuedIds.delete(key.id!); });
    }
  }

  async function connect(): Promise<void> {
    if (!running) return;
    const token = ++generation;
    await authTail;
    if (!running || token !== generation) return;
    const auth = await (deps.useAuth ?? useMultiFileAuthState)(settings.authDir);
    if (!running || token !== generation) return;
    if (!options.interactive && !auth.state.creds.me?.id) throw new Error("WhatsApp credentials are not paired. Run the explicit whatsapp:connect CLI first.");
    const socketConfig: Partial<SocketConfig> & { auth: SocketConfig["auth"] } = {
      auth: auth.state, logger: silentLogger, printQRInTerminal: false,
      syncFullHistory: false, shouldSyncHistoryMessage: () => false, emitOwnEvents: false,
      markOnlineOnConnect: false, generateHighQualityLinkPreview: false,
      enableRecentMessageCache: false, maxMsgRetryCount: 0,
      getMessage: async () => undefined,
      shouldIgnoreJid: (jid) => !normalizeOwnerJid(jid),
    };
    const active = (deps.makeSocket ?? makeWASocket)(socketConfig);
    sock = active;
    const onCreds = (): void => {
      if (!running || token !== generation) return;
      // Drain already accepted credential writes during reconnect/shutdown so a
      // just-linked CLI session cannot lose the final creds.update event.
      authTail = authTail.then(async () => {
        await auth.saveCreds();
        await chmod(settings.authDir, 0o700);
        await chmod(`${settings.authDir}/creds.json`, 0o600);
      }).catch(() => { if (running && token === generation) fail("WhatsApp credential persistence failed; bridge stopped."); });
    };
    const onConnection = (update: BaileysEventMap["connection.update"]): void => {
      if (!running || token !== generation || sock !== active) return;
      if (update.qr) {
        if (!options.interactive) { fail("WhatsApp credentials require explicit terminal re-pairing; gateway will not display a QR code."); return; }
        void import("qrcode-terminal").then(({ default: qr }) => {
          if (running && token === generation) {
            console.log("Scan in WhatsApp > Linked devices. This QR stays in this terminal only.");
            qr.generate(update.qr!, { small: true });
          }
        }).catch(() => fail("Terminal QR renderer unavailable; pairing stopped."));
      }
      if (update.connection === "open") {
        void timed(trustedAliases(active), 10_000).then((verified) => {
          if (!running || token !== generation || sock !== active) return;
          aliases = verified; ready = true;
          log("WhatsApp connected; authenticated owner self-chat verified.");
        }).catch(() => { if (running && token === generation) fail("MY_WHATSAPP_JID does not match a verified account identity; WhatsApp bridge stopped."); });
      }
      if (update.connection === "close") {
        ready = false;
        ++lifecycle;
        releasePrepared();
        disconnected();
        detach?.(); detach = undefined;
        sock = undefined;
        ++generation;
        void active.end(undefined).catch(() => {});
        const error = update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
        const status = error?.output?.statusCode;
        if ([DisconnectReason.loggedOut, DisconnectReason.badSession, DisconnectReason.connectionReplaced,
          DisconnectReason.forbidden, DisconnectReason.multideviceMismatch].includes(status as DisconnectReason)) {
          fail("WhatsApp session is unavailable; use the explicit terminal pairing CLI. No automatic pairing attempted.");
          return;
        }
        if (reconnects >= MAX_RECONNECTS) { fail("WhatsApp reconnect limit reached; restart explicitly."); return; }
        if (reconnectTimer) return;
        ++reconnects;
        const delay = deps.reconnectDelay?.(reconnects) ?? Math.min(30_000, 1000 * 2 ** (reconnects - 1));
        log(`WhatsApp reconnect scheduled (${reconnects}/${MAX_RECONNECTS}).`);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          void connect().catch(() => fail("WhatsApp reconnect failed; bridge stopped without pairing."));
        }, delay);
      }
    };
    const messageListener = (event: BaileysEventMap["messages.upsert"]): void => onMessages(event, active, token);
    active.ev.on("creds.update", onCreds);
    active.ev.on("connection.update", onConnection);
    active.ev.on("messages.upsert", messageListener);
    detach = () => {
      active.ev.off("creds.update", onCreds);
      active.ev.off("connection.update", onConnection);
      active.ev.off("messages.upsert", messageListener);
    };
  }
  async function start(): Promise<void> {
    if (stopping) await stopping;
    if (startTask) return startTask;
    if (running) return;
    const token = ++lifecycle;
    startTask = (async () => {
      if (deps.settings) settings = deps.settings;
      else {
        const { config } = await import("../config.js");
        settings = { jid: config.whatsappJid, authDir: config.whatsappAuthDir,
          ledgerPath: config.whatsappLedgerPath, mediaDir: config.whatsappMediaDir, queueLimit: config.whatsappQueueLimit };
      }
      if (token !== lifecycle) return;
      const normalized = normalizeOwnerJid(settings.jid);
      owner = normalized ?? "";
      if ((!normalized || normalized !== settings.jid) && !options.interactive) throw new Error("MY_WHATSAPP_JID must be an exact PN or LID user JID without a device suffix");
      if (!options.interactive) {
        try { await access(`${settings.authDir}/creds.json`); }
        catch { throw new Error("WhatsApp is not paired. Run the explicit whatsapp:connect CLI first; gateway never pairs automatically."); }
      }
      if (token !== lifecycle) return;
      await mkdir(settings.authDir, { recursive: true, mode: 0o700 });
      await chmod(settings.authDir, 0o700);
      if (token !== lifecycle) return;
      ledger = new WhatsAppLedger(settings.ledgerPath);
      refreshIds();
      failure = undefined; running = true; ready = false; aliases.clear(); reconnects = 0;
      await connect();
    })().catch(async (error) => {
      fail("WhatsApp bridge startup failed; no pairing attempted by the gateway.");
      await stop();
      throw error;
    }).finally(() => { startTask = undefined; });
    return startTask;
  }
  async function stop(): Promise<void> {
    if (stopping) return stopping;
    running = false; ready = false; ++generation; ++lifecycle;
    releasePrepared();
    disconnected();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    detach?.(); detach = undefined;
    const active = sock; sock = undefined;
    stopping = (async () => {
      await active?.end(undefined).catch(() => {});
      await Promise.all([incomingTail, sendTail, authTail]);
      ledger?.close(); ledger = undefined;
      aliases.clear(); agentSentIds.clear();
    })().finally(() => { stopping = undefined; });
    return stopping;
  }
  async function sendMessage(text: string): Promise<void> {
    if (typeof text !== "string" || !text.trim() || text.length > MAX_TEXT) throw new Error("WhatsApp reply must be nonempty and at most 32000 characters");
    await transport.sendMessage(owner, { text });
  }
  async function prepareFile(args: { filePath: string; caption?: string }): Promise<PreparedWhatsAppFile> {
    if (!running || !ready || !sock) throw new Error("WhatsApp bridge is not connected");
    const token = lifecycle;
    const mediaDeps = { sock: transport, jid: owner, agentSentIds, mediaDir: settings.mediaDir, allowAllFiles: true };
    const prepared = deps.prepareMedia
      ? await deps.prepareMedia(args, mediaDeps)
      : await (await import("./media.js")).prepareWhatsAppFile(args, mediaDeps);
    if (!running || !ready || lifecycle !== token) {
      prepared.release();
      throw new Error("WhatsApp bridge stopped while preparing the file");
    }
    let released = false;
    const tracked: PreparedWhatsAppFile = {
      preview: prepared.preview,
      release: () => {
        if (released) return;
        released = true; preparedFiles.delete(tracked); prepared.release();
      },
      execute: async () => {
        if (!running || !ready || lifecycle !== token || !preparedFiles.has(tracked)) throw new Error("WhatsApp bridge is not connected or file was released");
        try { return await prepared.execute(); } finally { tracked.release(); }
      },
    };
    preparedFiles.add(tracked);
    return tracked;
  }
  return { start, stop, sendMessage, prepareFile, agentSentIds,
    get socket() { return ready ? sock : undefined; },
    get connected() { return ready; }, get error() { return failure; },
    get queueDepth() { return pending; },
    get ownerJid() { return ready ? owner : undefined; },
  };
}
