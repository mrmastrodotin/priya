import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

type FailureMode = "valid" | "count" | "dimension" | "nonfinite" | "zero" | "overflow" | "http";
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "priya-ingestion-test-"));
const dataDir = path.join(testRoot, "data");
const backupsDir = path.join(testRoot, "backups");
fs.mkdirSync(dataDir);
fs.mkdirSync(backupsDir);
let mode: FailureMode = "valid";
let failAt = 1;
let calls = 0;
let batches: string[][] = [];
const serverErrors: unknown[] = [];
const server = http.createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/api/embed");
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { model: string; input: string[]; truncate?: boolean };
    assert.equal(body.model, "ingestion-test-model");
    assert.equal(body.truncate, false);
    assert.ok(Array.isArray(body.input) && body.input.length >= 1 && body.input.length <= 32);
    calls++;
    batches.push(body.input);
    if (mode === "http" && calls === failAt) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "disposable embedding failure" }));
      return;
    }
    const vectors = body.input.map(() => [1, 0, 0]);
    if (calls === failAt) {
      if (mode === "count") vectors.pop();
      if (mode === "dimension") vectors[0] = [1, 0];
      if (mode === "nonfinite") vectors[0] = [NaN, 0, 0];
      if (mode === "zero") vectors[0] = [0, 0, 0];
      if (mode === "overflow") vectors[0] = [1e300, 0, 0];
    }
    response.writeHead(200, { "content-type": "application/json" });
    // JSON cannot carry NaN; invalid numeric data becomes null on the wire.
    response.end(JSON.stringify({ embeddings: vectors }));
  } catch (error) {
    serverErrors.push(error);
    response.writeHead(500);
    response.end("test server error");
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");

process.env.PRIYA_DATA_DIR = dataDir;
process.env.PRIYA_BACKUPS_DIR = backupsDir;
process.env.OLLAMA_HOST = `http://127.0.0.1:${address.port}`;
process.env.OLLAMA_EMBED_MODEL = "ingestion-test-model";
process.env.DOC_OCR = "false";
process.env.DOC_MAX_CHUNKS = "4000";
process.env.NIGHTLY_ENABLED = "false";
process.env.EXTRACT_ENABLED = "false";
process.env.LIVE_ENABLED = "false";
process.env.VOICE_ENABLED = "false";
const { config, dataRoot, backupsRoot } = await import("../src/config.js");
const { MemoryStore } = await import("../src/memory.js");
const { ingestDocument, retrieveDocChunks } = await import("../src/documents.js");
const { OllamaEmbeddings } = await import("@langchain/ollama");
const memory = new MemoryStore(path.join(dataDir, "test.db"));
const libraryDir = path.join(dataDir, "documents");
const originalEmbed = OllamaEmbeddings.prototype.embedDocuments;

function reset(modeValue: FailureMode = "valid", failureBatch = 1): void {
  mode = modeValue;
  failAt = failureBatch;
  calls = 0;
  batches = [];
}
function directories(): string[] {
  return fs.existsSync(libraryDir) ? fs.readdirSync(libraryDir).sort() : [];
}
function counts(): { documents: number; chunks: number; fts: number | null } {
  const db = (memory as unknown as { db: { prepare(sql: string): { get(): unknown } } }).db;
  const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  return { documents: count("documents"), chunks: count("doc_chunks"), fts: memory.docChunksFts ? count("fts_doc_chunks") : null };
}
const noLog = () => {};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let assertions = 0;

try {
  assert.equal(dataRoot, dataDir);
  assert.equal(backupsRoot, backupsDir);
  assert.equal(config.nightlyEnabled, false);
  assert.equal(config.extractEnabled, false);
  assertions += 4;

  const structured = "# Exact heading\n\n| Column | Value |\n| --- | --- |\n| One | Two |\n\n- First line\n- Second line\n\n```text\nalpha  beta\n gamma\n```";
  reset();
  const first = await ingestDocument(memory, "../../same name.md", Buffer.from(structured), noLog);
  const firstDoc = memory.getDocument(first.id)!;
  assert.deepEqual(first.warnings, []);
  assert.equal(first.ocr, false);
  assert.equal(first.conversionStatus, "text");
  assert.equal(first.totalChunks, first.indexedChunks);
  assert.equal(memory.docChunksFor(first.id)[0].text, structured);
  assert.equal(fs.readFileSync(firstDoc.file, "utf8"), structured);
  assert.ok(uuid.test(path.basename(path.dirname(firstDoc.file))));
  assert.equal(path.dirname(path.dirname(firstDoc.file)), libraryDir);
  assertions += 8;

  const longText = Array.from({ length: 520 }, (_, index) =>
    `## Section ${index}\n\n` + `Digital chapter ${index} preserves ordinary extracted lines and exact reading order. `.repeat(10)
  ).join("\n\n") + "\n\nTAILSENTINELZEBRA late chapter carries the precise long-tail answer.";
  reset();
  const long = await ingestDocument(memory, "long-digital.md", Buffer.from(longText), noLog);
  const stored = memory.docChunksFor(long.id);
  assert.ok(long.chunks > 400);
  assert.equal(stored.length, long.totalChunks);
  assert.equal(long.indexedChunks, long.totalChunks);
  assert.equal(stored.at(-1)!.index, long.chunks - 1);
  assert.ok(stored.at(-1)!.text.includes("TAILSENTINELZEBRA"));
  assert.equal(batches.flat().length, stored.length);
  assert.equal(calls, Math.ceil(stored.length / 32));
  const tail = retrieveDocChunks(memory, "TAILSENTINELZEBRA", null, { k: 4 });
  assert.ok(tail.some((chunk) => chunk.docId === long.id && chunk.text.includes("TAILSENTINELZEBRA")));
  assert.ok(tail[0].source.startsWith(`document:${long.id}#chunk:`));
  assert.equal(retrieveDocChunks(memory, "ZXQUJUNRELATED", null, { docId: long.id }).length, 0);
  assert.equal(retrieveDocChunks(memory, "ZXQUJUNRELATED", null, { docId: long.id, allowOverview: true }).length, 4);
  assert.equal(retrieveDocChunks(memory, "ZXQUJUNRELATED", null, { allowOverview: true }).length, 0);
  assertions += 12;
  console.log(`Long digital document: ${long.chunks} / ${long.totalChunks} chunks stored; tail retrieved; ${calls} batches <=32.`);

  reset();
  const second = await ingestDocument(memory, "../../same name.md", Buffer.from("Another independent upload."), noLog);
  assert.notEqual(memory.getDocument(second.id)!.file, firstDoc.file);
  assert.ok(fs.existsSync(firstDoc.file));
  assertions += 2;

  for (const unicodeName of ["తెలుగు policy.txt", "తెలుగు policy (owner's \"copy\").txt"]) {
    reset();
    const unicode = await ingestDocument(memory, unicodeName, Buffer.from("Unicode document selection fixture."), noLog);
    const unicodeDoc = memory.getDocument(unicode.id)!;
    assert.equal(unicode.name, unicodeName);
    assert.equal(unicodeDoc.name, unicodeName);
    assert.equal(memory.findDocumentByName(unicodeName)?.id, unicode.id);
    assert.equal(path.dirname(path.dirname(unicodeDoc.file)), libraryDir);
    assert.ok(uuid.test(path.basename(path.dirname(unicodeDoc.file))));
    assertions += 5;
  }
  assert.ok(!first.name.includes("/") && !first.name.includes("\\"));
  assert.ok(first.name.length <= 120);
  assertions += 2;

  for (const failure of ["count", "dimension", "nonfinite", "zero", "overflow", "http"] as const) {
    const before = counts();
    const owned = directories();
    reset(failure, 2);
    await assert.rejects(ingestDocument(memory, `failure-${failure}.md`, Buffer.from(longText), noLog), /embed|dimension|finite|norm/i);
    assert.deepEqual(counts(), before);
    assert.deepEqual(directories(), owned);
    assert.equal(calls, 2);
    assertions += 4;
    console.log(`Rejected ${failure} in batch 2: no DB/FTS rows, no orphan upload, no retry.`);
  }

  // A malformed in-process provider can return real NaN, unlike JSON transport.
  const beforeNaN = counts();
  const dirsBeforeNaN = directories();
  OllamaEmbeddings.prototype.embedDocuments = async (texts: string[]) => texts.map(() => [1, NaN, 0]);
  await assert.rejects(ingestDocument(memory, "nan.md", Buffer.from(structured), noLog), /finite/i);
  OllamaEmbeddings.prototype.embedDocuments = originalEmbed;
  assert.deepEqual(counts(), beforeNaN);
  assert.deepEqual(directories(), dirsBeforeNaN);
  assertions += 3;

  const beforeCap = counts();
  const dirsBeforeCap = directories();
  reset();
  config.docMaxChunks = 2;
  await assert.rejects(ingestDocument(memory, "over-limit.md", Buffer.from(longText), noLog), /DOC_MAX_CHUNKS.*Nothing was indexed/i);
  config.docMaxChunks = 4000;
  assert.equal(calls, 0);
  assert.deepEqual(counts(), beforeCap);
  assert.deepEqual(directories(), dirsBeforeCap);
  assertions += 4;

  reset();
  const beforeEmpty = counts();
  const dirsBeforeEmpty = directories();
  await assert.rejects(ingestDocument(memory, "scaffold.md", Buffer.from("## Page 1\n*[Image OCR]\n[End OCR]*\n*[No text could be extracted from this page]*"), noLog), /no extractable text/i);
  assert.equal(calls, 0);
  assert.deepEqual(counts(), beforeEmpty);
  assert.deepEqual(directories(), dirsBeforeEmpty);
  assertions += 4;

  const beforeStorageFailure = counts();
  const dirsBeforeStorageFailure = directories();
  const originalAdd = memory.addDocChunk.bind(memory);
  let inserted = 0;
  memory.addDocChunk = (...args: Parameters<typeof originalAdd>) => {
    originalAdd(...args);
    if (++inserted === 2) throw new Error("forced storage failure after insert");
  };
  reset();
  await assert.rejects(ingestDocument(memory, "storage-rollback.md", Buffer.from(longText), noLog), /forced storage failure/);
  memory.addDocChunk = originalAdd;
  assert.deepEqual(counts(), beforeStorageFailure);
  assert.deepEqual(directories(), dirsBeforeStorageFailure);
  assertions += 3;

  const warning = "<img src=x onerror=alert(1)> OCR may be invented";
  const warningDoc = memory.addDocument("warning fixture", "disposable-fixture", 1, {
    warnings: [warning], ocr: true, totalChunks: 1, conversionStatus: "ocr-unverified",
  });
  memory.addDocChunk(warningDoc, 0, "WARNINGSENTINEL document text", new Float32Array([1, 0, 0]), "ingestion-test-model");
  const warningResult = retrieveDocChunks(memory, "WARNINGSENTINEL", null)[0];
  assert.deepEqual(warningResult.warnings, [warning]);
  assert.equal(warningResult.ocr, true);
  assert.equal(memory.getDocument(warningDoc)!.conversionStatus, "ocr-unverified");
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const chatHtml = fs.readFileSync(path.join(repoRoot, "web/index.html"), "utf8");
  const dashboardHtml = fs.readFileSync(path.join(repoRoot, "web/dashboard.html"), "utf8");
  const chatMatch = chatHtml.match(/var warnings = Array\.isArray\(r\.data\.warnings\)[\s\S]*?showAttachment\(r\.data\.name \|\| file\.name, status\);/);
  assert.ok(chatMatch);
  let displayed = "";
  vm.runInNewContext(chatMatch[0], {
    r: { data: { name: "warning fixture", chunks: 1, totalChunks: 1, indexedChunks: 1, warnings: [warning] } },
    file: { name: "fixture.md" },
    showAttachment: (_name: string, value: string) => { displayed = value; },
  });
  assert.ok(displayed.includes(warning));
  assert.ok(displayed.includes("Ready in library"));
  assert.ok(displayed.includes("1/1 chunks indexed"));
  assert.ok(!displayed.includes("active document"));
  assert.match(chatHtml, /getElementById\("attachmentState"\)\.textContent = status/);
  assert.match(dashboardHtml, /notice\.textContent = "Warning: " \+ warning/);
  assert.match(dashboardHtml, /item\.metadata && typeof item\.metadata === "object"/);
  assertions += 11;
  assert.deepEqual(serverErrors, []);
  console.log(`PASS ingestion hardening: ${assertions} checks, isolated DB and fake embeddings; no production data or models used.`);
} finally {
  OllamaEmbeddings.prototype.embedDocuments = originalEmbed;
  memory.close();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  fs.rmSync(testRoot, { recursive: true, force: true });
}
