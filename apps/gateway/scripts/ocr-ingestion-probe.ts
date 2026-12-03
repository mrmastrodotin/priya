// Actual conversion -> chunk -> embed -> SQLite, using only a synthetic local scan.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "priya-ocr-ingest-probe-"));
process.env.PRIYA_DATA_DIR = path.join(temporary, "data");
process.env.DOC_OCR = "true";
process.env.OLLAMA_OCR_MODEL = "minicpm-v4.6:1b";
process.env.OLLAMA_HOST = "http://127.0.0.1:11434";
const { config } = await import("../src/config.js");
const { MemoryStore } = await import("../src/memory.js");
const { ingestDocument, retrieveDocChunks } = await import("../src/documents.js");
const { embedText } = await import("../src/embeddings.js");
const memory = new MemoryStore(":memory:");
try {
  const syntheticScan = fs.readFileSync(new URL("../../../.auto/fixtures/scan_test_big.pdf", import.meta.url));
  const outcome = await ingestDocument(memory, "ocr-fixture.pdf", syntheticScan, (message) => console.log(message));
  assert.equal(outcome.ocr, true);
  assert.ok(outcome.warnings.length > 0);
  const rows = memory.docChunksFor(outcome.id);
  assert.match(rows.map((row) => row.text).join("\n"), /HELLO PRIYA 42/i);
  assert.ok(rows.every((row) => row.embeddingModel === config.embedModel && row.embeddingDimensions === 384));
  const hits = retrieveDocChunks(memory, "What text says HELLO PRIYA 42?", await embedText("What text says HELLO PRIYA 42?"));
  assert.ok(hits.some((hit) => hit.docId === outcome.id && hit.ocr && hit.warnings.length > 0));
  console.log(JSON.stringify({ pass: true, ocrModel: config.docOcrModel, embedModel: config.embedModel,
    chunks: rows.length, warnings: outcome.warnings, indexedText: rows.map((row) => row.text),
    storedVectors: memory.embeddingIndexStatus(config.embedModel), source: hits[0]?.source }, null, 2));
} finally {
  memory.close(); fs.rmSync(temporary, { recursive: true, force: true });
}
