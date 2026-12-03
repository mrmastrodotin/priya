import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { test, mock } from "node:test";
import { Agent, type Dispatcher } from "undici";
import type { downloadMediaMessage, WAMessage, WASocket } from "@whiskeysockets/baileys";
import { handleIncomingMedia, prepareWhatsAppFile, cleanupMedia, MAX_MEDIA_BYTES, type IncomingMediaOptions } from "./media.js";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
const pdf = Buffer.from("%PDF-1.7\nfixture");
function message(kind: "document" | "image" | "audio" = "document", overrides: Record<string, unknown> = {}): WAMessage {
  return {
    key: { remoteJid: "fixture@s.whatsapp.net", id: "fixture", fromMe: false },
    message: { [`${kind}Message`]: { url: "https://mmg.whatsapp.net/fixture", mediaKey: Buffer.alloc(32), mimetype: "text/plain", fileName: "fixture.txt", caption: "Owner caption", ...overrides } },
  } as WAMessage;
}
function options(root: string, data: Buffer, extra: Partial<IncomingMediaOptions> = {}): IncomingMediaOptions {
  return {
    mediaDir: root,
    validatePublicUrl: async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.hostname, "mmg.whatsapp.net");
      assert.equal(parsed.protocol, "https:");
      return parsed;
    },
    download: (async (_msg, type, opts) => {
      assert.equal(type, "buffer");
      assert.equal(opts.options?.redirect, "error");
      assert.ok(opts.options?.signal);
      assert.ok((opts.options as { dispatcher?: unknown }).dispatcher);
      return data;
    }) as typeof downloadMediaMessage,
    ...extra,
  };
}
async function sandbox() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "priya-media-test-"));
  return { directory, cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
}
function transport(sent: Array<{ jid: string; content: unknown }>, ids: Set<string>, record: string[] = []) {
  return {
    jid: "fixture@s.whatsapp.net", agentSentIds: ids, recordSent: (id: string) => record.push(id),
    sock: { sendMessage: async (jid: string, content: unknown) => {
      sent.push({ jid, content }); return { key: { id: "agent-sent-fixture" } };
    } } as Pick<WASocket, "sendMessage">,
  };
}

test("ordinary text is not treated as media", async () => {
  assert.equal(await handleIncomingMedia({ key: {}, message: { conversation: "hello" } } as WAMessage), null);
});

test("saves unique confidential paths and separates caption from capped UTF-8 context", async () => {
  const box = await sandbox();
  try {
    const source = Buffer.from("hello data\n" + "x".repeat(15_000));
    const msg = message("document", { fileName: "../../नमस्ते.txt", fileLength: source.length });
    const first = await handleIncomingMedia(msg, options(box.directory, source));
    const second = await handleIncomingMedia(msg, options(box.directory, source));
    assert.ok(first && second);
    assert.equal(first.ownerText, "Owner caption");
    assert.ok(first.context.includes(`Saved at: ${first.filePath}`));
    assert.ok(first.context.includes("hello data"));
    assert.ok(first.context.includes("truncated at 12000"));
    assert.ok(first.context.length <= 12_000);
    assert.notEqual(first.filePath, second.filePath);
    assert.match(path.basename(first.filePath), /^\d+_नमस्ते\.txt$/);
    assert.ok(path.relative(box.directory, first.filePath).startsWith("download-"));
    assert.deepEqual(await fs.readFile(first.filePath), source);
    if (process.platform !== "win32") assert.equal((await fs.stat(first.filePath)).mode & 0o777, 0o600);
  } finally { await box.cleanup(); }
});

test("fileLength rejects oversized and invalid long representations before downloader", async () => {
  const box = await sandbox();
  let called = 0;
  try {
    const deps = options(box.directory, Buffer.alloc(0), { download: (async () => { called++; return Buffer.alloc(0); }) as typeof downloadMediaMessage });
    await assert.rejects(handleIncomingMedia(message("document", { fileLength: MAX_MEDIA_BYTES + 1 }), deps), /limit/);
    await assert.rejects(handleIncomingMedia(message("document", { fileLength: { toString: () => "99999999999999999999" } }), deps), /limit/);
    await assert.rejects(handleIncomingMedia(message("document", { fileLength: -1 }), deps), /fileLength/);
    assert.equal(called, 0);
    assert.deepEqual(await fs.readdir(box.directory), []);
    await assert.rejects(handleIncomingMedia(message(), options(box.directory, Buffer.alloc(MAX_MEDIA_BYTES + 1))), /limit/);
  } finally { await box.cleanup(); }
});

test("URL/directPath validation prevents private targets and redirects", async () => {
  const box = await sandbox();
  try {
    for (const url of ["http://127.0.0.1/", "https://localhost/", "https://user:pass@mmg.whatsapp.net/", "https://evil.example/"]) {
      await assert.rejects(handleIncomingMedia(message("document", { url }), { mediaDir: box.directory, download: options(box.directory, Buffer.alloc(0)).download }));
    }
    await assert.rejects(handleIncomingMedia(message("document", { directPath: "//127.0.0.1/x" }), options(box.directory, Buffer.alloc(0))), /directPath/);
    const deps = options(box.directory, Buffer.from("x"), {
      download: (async (_msg, _type, sdkOptions) => {
        const dispatcher = (sdkOptions.options as unknown as { dispatcher: { dispatch(request: unknown, handler: unknown): boolean } }).dispatcher;
        assert.throws(() => dispatcher.dispatch({ origin: "https://127.0.0.1", path: "/", method: "GET" }, {}), /unapproved/);
        return Buffer.from("x");
      }) as typeof downloadMediaMessage,
    });
    assert.ok(await handleIncomingMedia(message(), deps));
  } finally { await box.cleanup(); }
});

test("actual SDK dispatcher buffers safely, rejects redirects/caps/compression and deadlines offline", async () => {
  const box = await sandbox();
  const sdk = (async (_msg, _type, sdkOptions) => {
    const response = await fetch("https://mmg.whatsapp.net/fixture", sdkOptions.options);
    if (!response.ok) throw new Error(`Fixture HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }) as typeof downloadMediaMessage;
  const run = () => handleIncomingMedia(message(), options(box.directory, Buffer.alloc(0), { download: sdk }));
  try {
    let secondRequest = false;
    const good = mock.method(Agent.prototype, "dispatch", function (_request: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
      queueMicrotask(() => {
        handler.onConnect?.(() => undefined);
        handler.onHeaders?.(200, [Buffer.from("content-length"), Buffer.from("7")], () => undefined, "OK");
        handler.onData?.(Buffer.from("fixture")); handler.onComplete?.([]);
      });
      return true;
    });
    const saved = await run(); assert.ok(saved?.context.includes("fixture")); good.mock.restore();
    for (const fixture of ["redirect", "declared", "stream", "compressed", "network"] as const) {
      const fake = mock.method(Agent.prototype, "dispatch", function (_request: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
        queueMicrotask(() => {
          let aborted = false;
          handler.onConnect?.((err) => { aborted = true; handler.onError?.(err ?? new Error("fixture abort")); });
          const headers = fixture === "declared" ? [Buffer.from("content-length"), Buffer.from(String(MAX_MEDIA_BYTES + 33))]
            : fixture === "compressed" ? [Buffer.from("content-encoding"), Buffer.from("gzip")]
              : fixture === "redirect" ? [Buffer.from("location"), Buffer.from("https://127.0.0.1/")] : [];
          handler.onHeaders?.(fixture === "redirect" ? 302 : 200, headers, () => undefined, "fixture");
          if (aborted) return;
          if (fixture === "stream") handler.onData?.(Buffer.alloc(MAX_MEDIA_BYTES + 33));
          else if (fixture === "network") handler.onError?.(new Error("fixture network failure"));
          if (!aborted && fixture !== "network") { secondRequest = true; handler.onComplete?.([]); }
        });
        return true;
      });
      await assert.rejects(run()); fake.mock.restore();
    }
    assert.equal(secondRequest, false);
    // SDK options signal is ignored by rc14; our independent deadline still rejects.
    mock.timers.enable({ apis: ["setTimeout"] });
    const pending = handleIncomingMedia(message(), options(box.directory, Buffer.alloc(0), {
      download: (async () => new Promise<Buffer>(() => undefined)) as typeof downloadMediaMessage,
    }));
    const rejection = assert.rejects(pending, /timed out/);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mock.timers.tick(60_001);
    await rejection;
    mock.timers.reset();
  } finally { mock.restoreAll(); mock.timers.reset(); await box.cleanup(); }
});

test("wrapped image uses mocked local OCR and preserves structured image", async () => {
  const box = await sandbox();
  let converted = 0;
  try {
    const base = message("image", { mimetype: "image/png", fileName: undefined });
    const wrapped = { ...base, message: { ephemeralMessage: { message: base.message } } };
    const result = await handleIncomingMedia(wrapped, options(box.directory, png, {
      convertDocumentText: async (file) => { converted++; assert.equal(path.extname(file), ".png"); return { text: "OCR invoice fixture", warnings: ["OCR unverified"] }; },
    }));
    assert.ok(result?.image);
    assert.equal(result.image.base64, png.toString("base64"));
    assert.equal(result.ownerText, "Owner caption");
    assert.ok(result.context.includes("OCR invoice fixture"));
    assert.ok(result.warnings.some((warning) => warning.includes("invent")));
    assert.equal(converted, 1);
  } finally { await box.cleanup(); }
});

test("PDFParse API always destroys parser and textless PDFs use local converter", async () => {
  const box = await sandbox();
  let destroyed = 0, converted = 0;
  try {
    const deps = options(box.directory, pdf, {
      pdfParser: () => ({ getText: async () => ({ text: "-- Page 1 --\n-- 1 of 1 --" }), destroy: async () => { destroyed++; } }),
      convertDocumentText: async () => { converted++; return { text: "scanned PDF text", warnings: ["local OCR"] }; },
    });
    const result = await handleIncomingMedia(message("document", { mimetype: "application/pdf", fileName: "scan.pdf" }), deps);
    assert.ok(result?.context.includes("scanned PDF text"));
    assert.equal(destroyed, 1); assert.equal(converted, 1);
    const failure = await handleIncomingMedia(message("document", { mimetype: "application/pdf", fileName: "failure.pdf" }), {
      ...deps, pdfParser: () => ({ getText: async () => { throw new Error("fixture parser failure"); }, destroy: async () => { destroyed++; } }),
    });
    assert.ok(failure?.context.includes("scanned PDF text"));
    assert.equal(destroyed, 2);
  } finally { await box.cleanup(); }
});

test("code is data-only; unknown, executable and mismatched MIME never convert", async () => {
  const box = await sandbox();
  let converted = 0;
  try {
    const extra = { convertDocumentText: async () => { converted++; return { text: "must not happen" }; } };
    const code = await handleIncomingMedia(message("document", { fileName: "script.py", mimetype: "text/plain" }), options(box.directory, Buffer.from("print('never executed')"), extra));
    assert.ok(code?.context.includes("print('never executed')"));
    const mismatch = await handleIncomingMedia(message("document", { fileName: "evil.png", mimetype: "image/png" }), options(box.directory, Buffer.from("MZfake executable"), extra));
    assert.ok(mismatch?.warnings.some((warning) => warning.includes("mismatch")));
    const binary = await handleIncomingMedia(message("document", { fileName: "bundle.zip", mimetype: "application/zip" }), options(box.directory, Buffer.from("PKfixture"), extra));
    assert.ok(binary?.context.includes("not executed, unpacked"));
    const utf8 = await handleIncomingMedia(message("document", { fileName: "bad.txt" }), options(box.directory, Buffer.from([0xc3, 0x28]), extra));
    assert.ok(utf8?.warnings.some((warning) => warning.includes("failed")));
    assert.equal(converted, 0);
  } finally { await box.cleanup(); }
});

test("audio STT uses only loopback fixed endpoint, separates transcript, retains file on failure", async () => {
  const box = await sandbox();
  const audio = Buffer.from("OggSfixture");
  let requested = 0;
  try {
    const deps = options(box.directory, audio, {
      voiceServiceUrl: "http://127.0.0.1:8100",
      fetch: (async (url, init) => {
        requested++; assert.equal(String(url), "http://127.0.0.1:8100/stt");
        assert.equal(init?.redirect, "error"); assert.equal(init?.method, "POST");
        assert.equal(new Uint8Array(init?.body as Uint8Array).length, audio.length);
        return Response.json({ text: "transcribed owner audio fixture" });
      }) as typeof fetch,
    });
    const result = await handleIncomingMedia(message("audio", { mimetype: "audio/ogg", fileName: undefined, caption: undefined }), deps);
    assert.equal(result?.ownerText, ""); assert.ok(result?.context.includes("transcribed owner audio fixture"));
    assert.equal(result?.audio?.base64, audio.toString("base64")); assert.equal(requested, 1);
    const refused = await handleIncomingMedia(message("audio", { mimetype: "audio/ogg", fileName: undefined }), { ...deps, voiceServiceUrl: "http://10.0.0.1:8100" });
    assert.ok(refused?.warnings.some((warning) => warning.includes("failed"))); assert.equal(requested, 1);
    assert.ok(refused && (await fs.stat(refused.filePath)).isFile());
  } finally { await box.cleanup(); }
});

test("outbound snapshots before approval, detects changed bytes, records IDs and sends once", async () => {
  const box = await sandbox();
  try {
    const file = path.join(box.directory, "attachment.txt"); await fs.writeFile(file, "approved bytes");
    const sent: Array<{ jid: string; content: unknown }> = [], ids = new Set<string>(), recorded: string[] = [];
    const deps = { ...transport(sent, ids, recorded), mediaDir: box.directory };
    const prepared = await prepareWhatsAppFile({ filePath: file, caption: "Owner-approved caption" }, deps);
    assert.equal(sent.length, 0); assert.ok(prepared.preview.includes("SHA-256:"));
    await prepared.execute();
    assert.equal(sent.length, 1); assert.ok(ids.has("agent-sent-fixture")); assert.deepEqual(recorded, ["agent-sent-fixture"]);
    const content = sent[0].content as { document: Buffer; caption: string };
    assert.equal(content.document.toString(), "approved bytes"); assert.equal(content.caption, "Owner-approved caption");
    await assert.rejects(prepared.execute(), /released|executed/);
    const changed = await prepareWhatsAppFile({ filePath: file }, deps); await fs.writeFile(file, "changed bytes");
    await assert.rejects(changed.execute(), /changed after approval/); assert.equal(sent.length, 1);
    const rejected = await prepareWhatsAppFile({ filePath: file }, deps); rejected.release();
    await assert.rejects(rejected.execute(), /released/);
  } finally { await box.cleanup(); }
});

test("outbound rejects secrets, non-roots, oversized files, and uses image/audio transport modes", async () => {
  const box = await sandbox();
  try {
    const root = path.join(box.directory, "media"); await fs.mkdir(root);
    const sent: Array<{ jid: string; content: unknown }> = [], deps = { ...transport(sent, new Set()), mediaDir: root };
    for (const name of [".env", ".env.local", "credentials.json", "token.json", "auth.json", "private-key.pem"]) {
      const file = path.join(root, name); await fs.writeFile(file, "synthetic fixture only");
      await assert.rejects(prepareWhatsAppFile({ filePath: file }, deps), /Confidential/);
    }
    const outside = path.join(box.directory, "outside.txt"); await fs.writeFile(outside, "fixture");
    await assert.rejects(prepareWhatsAppFile({ filePath: outside }, deps), /outside/);
    const huge = path.join(root, "huge.txt"); const handle = await fs.open(huge, "w"); await handle.truncate(MAX_MEDIA_BYTES + 1); await handle.close();
    await assert.rejects(prepareWhatsAppFile({ filePath: huge }, deps), /25 MiB/);
    const image = path.join(root, "fixture.png"); await fs.writeFile(image, png); await (await prepareWhatsAppFile({ filePath: image }, deps)).execute();
    assert.ok((sent[0].content as { image?: Buffer }).image);
    const audio = path.join(root, "fixture.ogg"); await fs.writeFile(audio, "OggSfixture"); await (await prepareWhatsAppFile({ filePath: audio }, deps)).execute();
    assert.equal((sent[1].content as { ptt: boolean }).ptt, false);
  } finally { await box.cleanup(); }
});

test("cleanup only removes old owned downloads and skips processing/pending protected paths", async () => {
  const box = await sandbox();
  try {
    const directory = path.join(box.directory, `download-${randomUUID()}`); await fs.mkdir(directory);
    const old = path.join(directory, "old.txt"), pending = path.join(directory, "pending.txt"), fresh = path.join(directory, "fresh.txt");
    for (const file of [old, pending, fresh]) await fs.writeFile(file, "fixture");
    const expired = new Date(Date.now() - 25 * 60 * 60 * 1000); await fs.utimes(old, expired, expired); await fs.utimes(pending, expired, expired);
    const arbitrary = path.join(box.directory, "not-ours.txt"); await fs.writeFile(arbitrary, "fixture"); await fs.utimes(arbitrary, expired, expired);
    const action = await prepareWhatsAppFile({ filePath: pending }, { ...transport([], new Set()), mediaDir: box.directory });
    assert.equal(await cleanupMedia(box.directory), 1); assert.ok((await fs.stat(pending)).isFile());
    action.release();
    assert.equal(await cleanupMedia(box.directory, new Set([pending])), 0);
    assert.equal(await cleanupMedia(box.directory), 1); assert.ok((await fs.stat(fresh)).isFile()); assert.ok((await fs.stat(arbitrary)).isFile());
    let processingFile = "";
    await handleIncomingMedia(message("image", { mimetype: "image/png", fileName: undefined }), options(box.directory, png, {
      convertDocumentText: async (file) => {
        processingFile = file; await fs.utimes(file, expired, expired);
        assert.equal(await cleanupMedia(box.directory), 0); return { text: "OCR fixture" };
      },
    }));
    assert.ok((await fs.stat(processingFile)).isFile()); assert.equal(await cleanupMedia(box.directory), 1);
  } finally { await box.cleanup(); }
});

test("symlink/junction media roots and outbound files are refused; cleanup never follows links", async (t) => {
  const box = await sandbox();
  try {
    const actual = path.join(box.directory, "actual"); await fs.mkdir(actual);
    const linked = path.join(box.directory, "linked");
    try { await fs.symlink(actual, linked, process.platform === "win32" ? "junction" : "dir"); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === "EPERM") { t.skip("Symlink privilege unavailable"); return; } throw err; }
    await assert.rejects(handleIncomingMedia(message(), options(linked, Buffer.from("fixture"))), /symlink|junction/);
    const file = path.join(actual, "fixture.txt"); await fs.writeFile(file, "fixture");
    await assert.rejects(prepareWhatsAppFile({ filePath: path.join(linked, "fixture.txt") }, { ...transport([], new Set()), mediaDir: box.directory }), /symlink|junction/);
    await assert.rejects(cleanupMedia(linked), /symlink|junction/);
    assert.ok((await fs.stat(file)).isFile());
  } finally { await box.cleanup(); }
});
