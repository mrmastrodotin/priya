import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../..", import.meta.url));

/** Quoting is syntax, never evaluation or variable expansion. */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const value = match[2].trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      let end = 1;
      for (; end < value.length; end++) {
        if (value[end] !== quote) continue;
        let backslashes = 0;
        for (let index = end - 1; index >= 0 && value[index] === "\\"; index--) backslashes++;
        if (quote === "'" || backslashes % 2 === 0) break;
      }
      if (end === value.length || !/^\s*(?:#.*)?$/.test(value.slice(end + 1))) continue;
      const quoted = value.slice(1, end);
      out[match[1]] = quote === '"' ? quoted.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\r/g, "\r") : quoted;
    } else {
      out[match[1]] = value.replace(/\s+#.*$/, "").trimEnd();
    }
  }
  return out;
}

/** process.env wins; the config file is always relative to the project, not cwd. */
function loadDotEnv(): Record<string, string> {
  try { return parseDotEnv(fs.readFileSync(path.join(root, ".env"), "utf8")); }
  catch { return {}; }
}

const env: Record<string, string | undefined> = { ...loadDotEnv(), ...process.env };

export const dataRoot = path.resolve(root, env.PRIYA_DATA_DIR || "data");
export const backupsRoot = path.resolve(root, env.PRIYA_BACKUPS_DIR || "backups");

function allowedRootPaths(): string[] {
  const entries = (env.ALLOWED_ROOT_PATHS ?? "*").split(";").map((entry) => entry.trim()).filter(Boolean);
  if (!entries.length || entries.length > 128) throw new Error("ALLOWED_ROOT_PATHS must contain 1-128 roots separated by semicolons");
  return [...new Set(entries.map((entry) => {
    if (entry === "*") return entry;
    if (entry.length > 4096 || /[\u0000-\u001f*?]/.test(entry) || /^[\\/]{2}/.test(entry)) throw new Error("ALLOWED_ROOT_PATHS must contain local paths or '*'");
    return path.resolve(root, entry);
  }))];
}
function whatsappAuthDirectory(): string {
  if (env.WHATSAPP_AUTH_DIR) return path.resolve(root, env.WHATSAPP_AUTH_DIR);
  const oldDirectory = path.join(dataRoot, "whatsapp-auth");
  const projectDirectory = path.join(root, "whatsapp_auth");
  // Keep an existing login in place; never move or copy authentication material.
  if (!fs.existsSync(path.join(projectDirectory, "creds.json")) && fs.existsSync(path.join(oldDirectory, "creds.json"))) return oldDirectory;
  return projectDirectory;
}

function positiveInteger(key: string, fallback: number): number {
  const value = Number(env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}

function boundedPositiveInteger(key: string, fallback: number, maximum: number): number {
  const value = positiveInteger(key, fallback);
  if (value > maximum) throw new Error(`${key} must not exceed ${maximum}`);
  return value;
}

function scoreThreshold(key: string, fallback: number): number {
  const value = Number(env[key] ?? fallback);
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${key} must be between 0 and 1`);
  return value;
}

/** OLLAMA_HOST may come from the owner's system env in bare forms ("0.0.0.0",
 *  "127.0.0.1:11435") — normalise to a full http URL with a port. */
function normalizeOllamaHost(raw: string): string {
  let v = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(v)) v = "http://" + v;
  try {
    const u = new URL(v);
    if (!u.port) u.port = "11434";
    // "0.0.0.0" means "listening on all interfaces" — as a client destination
    // it must be loopback instead.
    if (u.hostname === "0.0.0.0") u.hostname = "127.0.0.1";
    return u.origin;
  } catch {
    return "http://127.0.0.1:11434";
  }
}

export const config = {
  port: Number(env.PORT ?? 3000),
  ollamaHost: normalizeOllamaHost(env.OLLAMA_HOST ?? "http://127.0.0.1:11434"),
  ollamaModel:
    env.OLLAMA_MODEL ?? "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M",
  keepAlive: env.OLLAMA_KEEP_ALIVE ?? "30m",
  numCtx: Number(env.OLLAMA_NUM_CTX ?? 4096),
  // The Gemma E4B variant "thinks" by default (~25–50 s stall before the first
  // visible token). Companion chat runs with thinking off; extraction (Phase 3)
  // may turn it on. Set OLLAMA_THINK=true to re-enable.
  think: (env.OLLAMA_THINK ?? "false") === "true",
  // Multi-step task orchestrator enables step-by-step thinking by default so
  // LFM3 reasons one step at a time instead of pushing all actions at once.
  taskThink: (env.TASK_THINK ?? "true") === "true",
  // "auto" feeds vision + text in the same stream when ollamaModel is multimodal.
  unifiedVision: (env.UNIFIED_VISION ?? "auto").trim().toLowerCase(),
  workingMemoryTurns: Number(env.WORKING_MEMORY_TURNS ?? 20),
  // Phase 3 extraction: how long after the last exchange before the quiet
  // memory-review pass runs (ms), and whether it may use thinking.
  extractEnabled: (env.EXTRACT_ENABLED ?? "true") === "true",
  extractIdleMs: Number(env.EXTRACT_IDLE_MS ?? 20_000),
  extractThink: (env.EXTRACT_THINK ?? "false") === "true",
  // Let the extractor auto-supersede outdated facts. Off by default: the small
  // model hallucinated a cross-category supersedes in testing (replaced the
  // owner's name with a study fact). Owner corrections via /memory stay the
  // safe path until extractor reliability is proven.
  extractSupersede: (env.EXTRACT_SUPERSEDE ?? "false") === "true",
  // Phase 4 episodic recall: embedding model + how many episodes (min similarity)
  // get injected into each prompt alongside profile facts.
  embedModel: env.OLLAMA_EMBED_MODEL ?? "all-minilm:l6-v2",
  recallEpisodes: Number(env.RECALL_EPISODES ?? 3),
  recallMinSim: Number(env.RECALL_MIN_SIM ?? 0.35),
  // Recency decay half-life (days) blended into episode recall scoring.
  recallHalfLifeDays: Number(env.RECALL_HALFLIFE_DAYS ?? 45),
  // Phase 4.6 self-learning: web research is owner-initiated only (`research
  // <topic>`). The only internet touch in the whole system — everything else
  // stays 127.0.0.1. Set SEARCH_ENABLED=false to disable entirely.
  searchEnabled: (env.SEARCH_ENABLED ?? "true") === "true",
  searchTimeoutMs: Number(env.SEARCH_TIMEOUT_MS ?? 15_000),
  // Vision OCR can invent text; uploads report it as unverified.
  docOcr: (env.DOC_OCR ?? "true") === "true",
  // LFM3-VL-2B matched MiniCPM on all three OCR fixtures (3/3 exact, 10/10
  // values, 0.0 WER), ran faster, and is the only one that could ground GUI
  // controls at all. See .docs/19-lfm3-vision.md.
  docOcrModel: env.OLLAMA_OCR_MODEL ?? "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M",
  // Coordinate space a vision model reports targets in. "auto" reads the model
  // name: LFM3-VL emits a 0..1000 normalized grid (verified on fixtures),
  // while MiniCPM/Moondream emit image pixels. Getting this wrong rejects
  // every correct answer, so it is explicit and overridable.
  visionCoordinateSpace: (env.VISION_COORDINATE_SPACE ?? "auto").trim().toLowerCase(),
  docPython: env.PRIYA_PYTHON ?? "python",
  docConvertTimeoutMs: positiveInteger("DOC_CONVERT_TIMEOUT_MS", 180_000),
  docMaxChunks: positiveInteger("DOC_MAX_CHUNKS", 4000),
  docRecallChunks: positiveInteger("DOC_RECALL_CHUNKS", 4),
  docRecallMinSim: scoreThreshold("DOC_RECALL_MIN_SIM", 0.35),
  // Disable the in-process schedule in disposable tests.
  nightlyEnabled: (env.NIGHTLY_ENABLED ?? "true") === "true",
  nightlyHour: Number(env.NIGHTLY_HOUR ?? 3),
  // Phase 5 voice: Python service (faster-whisper STT + Pocket TTS locked voice)
  voiceServiceUrl: (env.VOICE_SERVICE_URL ?? "http://127.0.0.1:8100").replace(/\/+$/, ""),
  voiceEnabled: (env.VOICE_ENABLED ?? "true") === "true",
  // Optional cloud reasoning escalation (owner request, 2026-12-04). OFF by
  // default and never a fallback: only an explicit owner phrase for that one
  // exchange. The key is read here and never persisted to memory or logs.
  cloudEscalationEnabled: (env.CLOUD_ESCALATION_ENABLED ?? "false") === "true",
  cloudEscalationUrl: (env.CLOUD_ESCALATION_URL ?? "").trim(),
  cloudEscalationKey: (env.CLOUD_ESCALATION_KEY ?? "").trim(),
  cloudEscalationModel: (env.CLOUD_ESCALATION_MODEL ?? "reasoning-model").trim(),
  // Phase 4.7 tools: WhatsApp sending (CallMeBot; empty = wa.me link fallback)
  // and MCP servers ("name=command args;name2=cmd2"). Tool actions are
  // owner-initiated through chat only.
  whatsappPhone: (env.WHATSAPP_PHONE ?? "").replace(/\D/g, ""),
  whatsappApiKey: (env.WHATSAPP_APIKEY ?? "").trim(),
  // These cloud/account connections are opt-in; tokens never enter model context.
  memoryToolsEnabled: (env.MEMORY_TOOLS_ENABLED ?? "true") === "true",
  filesEnabled: (env.FILES_ENABLED ?? "true") === "true",
  terminalEnabled: (env.TERMINAL_ENABLED ?? "false") === "true",
  computerUseEnabled: (env.COMPUTER_USE_ENABLED ?? "false") === "true",
  computerUseMaxSteps: boundedPositiveInteger("COMPUTER_USE_MAX_STEPS", 12, 100),
  requireConfirmationForRisky: (env.REQUIRE_CONFIRMATION_FOR_RISKY ?? "true") !== "false",
  allowedRootPaths: allowedRootPaths(),
  fileBackupsDir: path.resolve(dataRoot, "file_backups"),
  whatsappEnabled: (env.WHATSAPP_ENABLED ?? "false") === "true",
  toolTimeoutMs: positiveInteger("TOOL_TIMEOUT_MS", 60_000),
  // How long a browser approval card stays actionable. Long enough for the owner
  // to read a full frozen preview before deciding; still bounded.
  osApprovalTtlMs: positiveInteger("OS_APPROVAL_TTL_MS", 600_000),
  terminalTimeoutMs: positiveInteger("TERMINAL_TIMEOUT_MS", 30_000),
  computerArtifactsDir: path.resolve(dataRoot, "computer-artifacts"),
  gmailEnabled: (env.GMAIL_ENABLED ?? "false") === "true",
  gmailCredentialsPath: path.resolve(root, env.GMAIL_CREDENTIALS_PATH || "credentials.json"),
  gmailTokenPath: path.resolve(root, env.GMAIL_TOKEN_PATH || "token.json"),
  whatsappBridgeEnabled: (env.WHATSAPP_BRIDGE_ENABLED ?? "false") === "true",
  whatsappJid: (env.MY_WHATSAPP_JID ?? "").trim(),
  whatsappAuthDir: whatsappAuthDirectory(),
  whatsappMediaDir: path.resolve(root, env.WHATSAPP_MEDIA_DIR || "whatsapp_media"),
  whatsappMaxMediaBytes: positiveInteger("WHATSAPP_MAX_MEDIA_BYTES", 25 * 1024 * 1024),
  whatsappQueueLimit: positiveInteger("WHATSAPP_QUEUE_LIMIT", 32),
  whatsappMediaRetentionMs: 24 * 60 * 60_000,
  whatsappLedgerPath: path.resolve(dataRoot, "whatsapp-bridge.db"),
  whatsappTranscriptionProvider: env.WHATSAPP_TRANSCRIPTION_PROVIDER ?? "local",
  openaiApiKey: (env.OPENAI_API_KEY ?? "").trim(),
  mcpServers: (env.MCP_SERVERS ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const eq = entry.indexOf("=");
      const name = eq > 0 ? entry.slice(0, eq).trim() : "mcp";
      const rest = eq > 0 ? entry.slice(eq + 1).trim() : entry;
      if (/^https?:\/\//i.test(rest)) {
        // Remote MCP server (streamable HTTP). Headers come from env only —
        // never literals in config. Google Stitch uses X-Goog-Api-Key.
        const headers: Record<string, string> = {};
        if (/googleapis\.com/i.test(rest) && env.STITCH_API_KEY) {
          headers["X-Goog-Api-Key"] = env.STITCH_API_KEY;
        }
        return { name, url: rest, headers };
      }
      return { name, command: rest.split(/\s+/)[0] ?? "", args: rest.split(/\s+/).slice(1) };
    })
    .filter((s) => s.url || s.command),
  // Phase 8 live context: keyless blind-pull public feeds on a fixed timer.
  // Static URLs only — the remote servers learn nothing about the owner
  // (rounded city coords, no queries, no agent fingerprint). Owner-initiated
  // lookups (wiki/define) additionally pass the sanitizer in live.ts.
  liveEnabled: (env.LIVE_ENABLED ?? "true") === "true",
  liveIntervalMs: Number(env.LIVE_INTERVAL_MS ?? 30 * 60_000),
  liveCity: env.LIVE_CITY ?? "Hyderabad",
  liveLat: Number(env.LIVE_LAT ?? 17.39),
  liveLon: Number(env.LIVE_LON ?? 78.49),
  liveFeeds: (env.LIVE_FEEDS ?? "weather,news_in,hn,sec,cricket,holidays")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  liveTimeoutMs: Number(env.LIVE_TIMEOUT_MS ?? 15_000),
  // Static, common browser UA — the remote server never learns an agent fetched.
  liveUserAgent:
    env.LIVE_USER_AGENT ??
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
};

/** True when the central execution model accepts vision + text in one stream. */
export function isUnifiedVision(): boolean {
  if (config.unifiedVision === "true") return true;
  if (config.unifiedVision === "false") return false;
  return config.ollamaModel === config.docOcrModel || /\b(lfm3|vl|vision|omni)\b/i.test(config.ollamaModel);
}
