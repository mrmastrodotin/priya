/** Offline storage regression suite: fresh temporary databases only; fetch is mocked. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryStore } from "../src/memory.js";
import { cosine, embedText, embeddingMetadata, validateEmbedding } from "../src/embeddings.js";
import { recallEpisodes } from "../src/diary.js";

let passed = 0;
const check = async (name: string, test: () => void | Promise<void>): Promise<void> => {
  await test();
  passed++;
  console.log(`PASS  ${name}`);
};
const model = "fixture-model";
const vector = new Float32Array([1, 0, 0]);

await check("strict dimensions, finite coordinates and nonzero norm", () => {
  assert.equal(cosine(vector, new Float32Array([1, 0])), 0);
  assert.equal(cosine(vector, new Float32Array([NaN, 0, 0])), 0);
  assert.throws(() => validateEmbedding(new Float32Array([NaN, 0])));
  assert.throws(() => validateEmbedding(new Float32Array([0, 0])));
});

await check("relevant low-importance facts, stable profile, correction and immediate invalidation", () => {
  const memory = new MemoryStore(":memory:");
  try {
    const relevant = memory.create({ category: "goal", fact: "Study orbital mechanics", importance: 0.01 });
    const stable = memory.create({ category: "profile", fact: "Favorite color blue", importance: 1 });
    for (let i = 0; i < 40; i++) memory.create({ category: "routine", fact: `Unrelated routine ${i}`, importance: 1 });
    assert.equal(memory.factCandidates("orbital", null)[0].id, relevant.id);
    const recall = memory.recallBlock(12, "orbital", null) ?? "";
    assert(recall.includes(stable.fact));
    assert(recall.includes(relevant.fact));
    assert(!recall.includes("Unrelated routine"));
    assert(memory.setFactEmbedding(relevant.id, vector, model, relevant.fact));
    assert.equal(memory.factCandidates("astronomy", vector, 12, model)[0].id, relevant.id);
    memory.update(relevant.id, { fact: "Study aquatic biology" });
    assert.equal(memory.factCandidates("astronomy", vector, 12, model).length, 0);
    assert.equal(memory.factCandidates("orbital", null).length, 0);
    const correction = memory.supersede(relevant.id, { fact: "Study botany" });
    assert.equal(memory.factCandidates("aquatic", null).length, 0);
    assert.equal(memory.factCandidates("botany", null)[0].id, correction.replacement.id);
    assert(memory.remove(correction.replacement.id));
    assert.equal(memory.get(relevant.id)?.superseded_by, correction.replacement.id);
    assert(!memory.listActive().some((row) => row.id === relevant.id));
    assert.equal(memory.factCandidates("aquatic", null).length, 0);
    memory.reconcileIndexes();
    assert.equal(memory.factCandidates("aquatic", null).length, 0, "deleting a replacement must not resurrect predecessor history");
    assert.equal(memory.recallBlock(1)?.split("\n").filter((line) => line.startsWith("- ")).length, 1);
    memory.remove(stable.id);
    assert(!memory.recallBlock(12, "orbital")?.includes(stable.fact));
  } finally { memory.close(); }
});

await check("global documents, model isolation, metadata, unambiguous lookup and FTS-first deletion", () => {
  const memory = new MemoryStore(":memory:");
  try {
    const older = memory.addDocument("Physics handbook", "fixture", 1, { warnings: ["synthetic"], ocr: false, totalChunks: 1, conversionStatus: "fixture" });
    memory.addDocChunk(older, 0, "stellar astronomy", vector, model);
    const newer = memory.addDocument("Biology handbook", "fixture", 1);
    memory.addDocChunk(newer, 0, "plants and botany", null);
    assert.equal(memory.docCandidates("space", vector, null, 4, model)[0].docId, older);
    assert.equal(memory.docCandidates("stellar", null)[0].kw, 1);
    assert.equal(memory.docCandidates("space", vector, null, 4, "other-model").length, 0);
    assert.equal(memory.docCandidates("space", new Float32Array([1, 0]), null, 4, model).length, 0);
    assert.equal(memory.docChunksFor(older, "other-model")[0].embedding, null);
    assert.equal(memory.getDocument(older)?.warnings?.[0], "synthetic");
    assert.equal(memory.findDocumentByName("handbook"), null);
    assert.equal(memory.findDocumentByName("Physics handbook")?.id, older);
    assert.equal(memory.findDocumentByName(`#${newer}`)?.id, newer);
    assert.equal(memory.findDocumentByName(""), null);
    assert.equal(memory.docChunkCandidates("plants", null, 4, { docId: newer })[0].docId, newer);
    assert(memory.deleteDocument(older));
    assert.equal(memory.docCandidates("stellar", null).length, 0);
    assert.equal(memory.docChunksFor(older).length, 0);
  } finally { memory.close(); }
});

await check("literal identifier collisions, quoted phrases, phrase priority and duplicate chunks", () => {
  const memory = new MemoryStore(":memory:");
  try {
    const document = memory.addDocument("Invoices", "fixture", 6);
    memory.addDocChunk(document, 0, "Invoice INV-2026-105 paid; unrelated total 104.", vector, model);
    memory.addDocChunk(document, 1, "Invoice INV-2026-104 remains pending.", null);
    memory.addDocChunk(document, 2, "Invoice INV-2026-1040 has a different balance.", vector, model);
    memory.addDocChunk(document, 3, "Invoice INV 2026 104 was tokenized, not a literal identifier.", vector, model);
    memory.addDocChunk(document, 4, "Invoice INV-2026-104 remains pending.", null);
    memory.addDocChunk(document, 5, "Invoice INV-2026-104 remains pending. Additional details.", null);
    const matches = memory.docCandidates("What is INV-2026-104?", vector, null, 12, model);
    assert.equal(matches.length, 2);
    assert(matches.every((row) => row.text.includes("INV-2026-104 remains") && row.exact));
    assert.equal(matches[0].index, 1, "exact lexical evidence outranks high-similarity conflicting codes");
    assert.equal(memory.docCandidates("INV-2026-106", vector, null, 12, model).length, 0);
    const wrong = memory.create({ category: "goal", fact: "Invoice INV-2026-105 paid; unrelated total 104" });
    memory.setFactEmbedding(wrong.id, vector, model);
    const right = memory.create({ category: "goal", fact: "Invoice INV-2026-104 pending", importance: 0.01 });
    assert.equal(memory.factCandidates("INV-2026-104", vector, 12, model)[0].id, right.id);
    assert.equal(memory.factCandidates("INV-2026-104", vector, 12, model).length, 1);
    memory.addKnowledge({ topic: "Invoice", note: "INV-2026-105 paid; unrelated 104" });
    const note = memory.addKnowledge({ topic: "Invoice", note: "INV-2026-104 pending" });
    assert.equal(memory.knowledgeCandidates("INV-2026-104")[0].id, note);
    memory.addEpisode({ summary: "INV-2026-105 paid; unrelated 104", embedding: vector, embeddingModel: model });
    const episode = memory.addEpisode({ summary: "INV-2026-104 pending", embedding: null });
    assert.equal(memory.episodeCandidates("INV-2026-104", vector, 12, model)[0].id, episode);
    assert.equal(memory.episodeCandidates("INV-2026-104", vector, 12, model).length, 1);
    const phrases = memory.addDocument("Network glossary", "fixture", 3);
    memory.addDocChunk(phrases, 0, "Address systems use network routing", vector, model);
    memory.addDocChunk(phrases, 1, "A network address identifies the subnet", null);
    memory.addDocChunk(phrases, 2, "A /26 subnet has 64 addresses", null);
    assert.equal(memory.docCandidates('Find "network address"', vector, null, 12, model)[0].index, 1);
    assert.equal(memory.docCandidates('Find "network address"', vector, null, 12, model).length, 1);
    assert.equal(memory.docCandidates("network address", vector, phrases, 1, model)[0].index, 1);
    assert.equal(memory.docCandidates("How many addresses in /26?", null, phrases)[0].index, 2);
  } finally { memory.close(); }
});

await check("legacy unknown vectors are lexical-only; explicit repair and fallback honor model/dimensions", () => {
  const memory = new MemoryStore(":memory:");
  try {
    const legacy = memory.addEpisode({ summary: "legacy space diary", embedding: vector });
    assert(!memory.episodeCandidates("astronomy", vector, 12, model).some((row) => row.id === legacy));
    assert.equal(memory.episodeCandidates("legacy", null)[0].id, legacy);
    assert(memory.setEpisodeEmbedding(legacy, vector, model, "legacy space diary"));
    memory.vecAvailable = false;
    memory.ftsAvailable = false;
    assert.equal(memory.episodeCandidates("astronomy", vector, 12, model)[0].id, legacy);
    assert.equal(memory.episodeCandidates("astronomy", vector, 12, "other-model").length, 0);
    assert.equal(memory.episodeCandidates("astronomy", new Float32Array([1, 0]), 12, model).length, 0);
    assert.equal(memory.allEpisodesWithEmbeddings("other-model").length, 0);
    assert.equal(recallEpisodes(memory, "legacy", null, 3, 0.1, model)[0].id, legacy);
    assert.equal(recallEpisodes(memory, "unrelated", null, 3, 0.1, model).length, 0);
  } finally { memory.close(); }
});

await check("nested-safe rollback and durable review cancellation/stage SQL treats input literally", () => {
  const memory = new MemoryStore(":memory:");
  try {
    const id = memory.enqueueReview("owner's session", { user: "'; DROP TABLE facts;--", assistant: "fixture" });
    assert(memory.reviewExists([id]));
    memory.transaction(() => {
      memory.markReviewStage([id], "facts");
      assert.throws(() => memory.transaction(() => {
        memory.create({ category: "like", fact: "must rollback" });
        throw new Error("fixture rollback");
      }));
      assert.equal(memory.pendingReviews()[0].facts_done, 1);
    });
    assert.equal(memory.factCandidates("rollback", null).length, 0);
    memory.finishReviews([id]);
    assert(memory.reviewExists([id]), "an incomplete review cannot be silently finished");
    memory.markReviewStage([id], "episode");
    memory.finishReviews([id]);
    assert.equal(memory.pendingReviews().length, 0);
    const canceled = memory.enqueueReview("cancel", { user: "x", assistant: "y" });
    memory.cancelReviews("cancel");
    assert(!memory.reviewExists([canceled]));
    assert(!memory.reviewExists([]));
    assert.throws(() => memory.transaction(() => Promise.resolve()), /synchronous/);
    memory.create({ category: "goal", fact: "database still usable" });
  } finally { memory.close(); memory.close(); }
});

await check("background indexing optimistic guards and research sources", async () => {
  const memory = new MemoryStore(":memory:");
  try {
    const fact = memory.create({ category: "goal", fact: "pending old astronomy" });
    const knowledge = memory.addKnowledge({ topic: "Chemistry", note: "molecular bonds", sources: "synthetic citation" });
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const run = memory.indexPendingMemories({ model, embed: async () => {
      if (++calls === 1) { started(); await gate; }
      return vector;
    } });
    await began;
    memory.update(fact.id, { fact: "pending new biology" });
    release();
    assert.deepEqual(await run, { indexed: 1, skipped: 1, failed: 0 });
    assert.equal(memory.factCandidates("synonym", vector, 12, model).length, 0);
    const research = memory.knowledgeCandidates("synonym", 2, vector, model)[0];
    assert.equal(research.id, knowledge);
    assert.equal(research.sources, "synthetic citation");
    assert.deepEqual(await memory.indexPendingMemories({ model, embed: async () => vector }), { indexed: 1, skipped: 0, failed: 0 });
    assert.equal(memory.getEmbeddingRepairCandidates({ model }).length, 0);
    assert.equal(memory.embeddingIndexStatus(model).find((row) => row.kind === "fact")?.valid, 1);
    memory.deleteKnowledge(knowledge);
    assert.equal(memory.knowledgeCandidates("Chemistry").length, 0);
  } finally { memory.close(); }
});

await check("legacy FTS backfill, queue persistence, vec_rowid reconciliation and archived exclusion", () => {
  const directory = mkdtempSync(join(tmpdir(), "priya-storage-test-"));
  const file = join(directory, "fixture.db");
  let memory: MemoryStore | undefined;
  let direct: DatabaseSync | undefined;
  try {
    direct = new DatabaseSync(file);
    direct.exec(`
      CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,category TEXT NOT NULL,fact TEXT NOT NULL,confidence REAL DEFAULT .9,importance REAL DEFAULT .8,source TEXT DEFAULT 'owner',superseded_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE episodes(id INTEGER PRIMARY KEY AUTOINCREMENT,summary TEXT NOT NULL,embedding BLOB,kind TEXT DEFAULT 'chat',source_chat TEXT,created_at TEXT NOT NULL);
      CREATE TABLE knowledge(id INTEGER PRIMARY KEY AUTOINCREMENT,topic TEXT,note TEXT,sources TEXT,learned_at TEXT);
      CREATE TABLE documents(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT,file TEXT,chunks INTEGER,created_at TEXT);
      CREATE TABLE doc_chunks(id INTEGER PRIMARY KEY AUTOINCREMENT,doc_id INTEGER,chunk_index INTEGER,text TEXT,embedding BLOB);
    `);
    direct.prepare("INSERT INTO facts(category,fact,created_at,updated_at) VALUES (?,?,?,?)").run("goal", "owner's orbital study", "2000", "2000");
    direct.prepare("INSERT INTO episodes(summary,embedding,created_at) VALUES (?,?,?)").run("legacy orbital diary", Buffer.alloc(1536), "2000");
    direct.prepare("INSERT INTO episodes(summary,created_at) VALUES (?,?)").run("vector free orbital diary", "2000");
    direct.prepare("INSERT INTO knowledge(topic,note,learned_at) VALUES (?,?,?)").run("Legacy orbital", "owner's citation", "2000");
    direct.prepare("INSERT INTO documents(name,file,chunks,created_at) VALUES (?,?,?,?)").run("Legacy textbook", "fixture", 1, "2000");
    direct.prepare("INSERT INTO doc_chunks(doc_id,chunk_index,text) VALUES (?,?,?)").run(1, 0, "orbital textbook passage");
    direct.close(); direct = undefined;
    memory = new MemoryStore(file);
    assert(memory.factsFts && memory.ftsAvailable && memory.knowledgeFts && memory.docChunksFts);
    assert(memory.factCandidates("orbital", null).length);
    assert.equal(memory.episodeCandidates("orbital", null).length, 2);
    assert(memory.knowledgeCandidates("orbital").length);
    assert(memory.docCandidates("orbital", null).length);
    assert.equal(memory.episodesForRecall().length, 0);
    const reviews = [memory.enqueueReview("persist", { user: "fixture", assistant: "fixture" })];
    memory.markReviewStage(reviews, "facts");
    const minilm = new Float32Array(384); minilm[0] = 1;
    const first = memory.addEpisode({ summary: "first mapped vector", embedding: minilm, embeddingModel: "fixture-384" });
    const second = memory.addEpisode({ summary: "second mapped vector", embedding: minilm, embeddingModel: "fixture-384" });
    memory.deleteEpisode(first);
    const third = memory.addEpisode({ summary: "third mapped vector", embedding: minilm, embeddingModel: "fixture-384" });
    assert(memory.episodeCandidates("none", minilm, 12, "fixture-384").some((row) => row.id === third));
    memory.close(); memory = undefined;
    direct = new DatabaseSync(file);
    direct.prepare("UPDATE episodes SET vec_rowid = (SELECT vec_rowid FROM episodes WHERE id = ?) WHERE id = ?").run(second, third);
    direct.prepare("UPDATE episodes SET embedding_text_hash = ? WHERE id = ?").run("stale", second);
    direct.prepare("UPDATE episodes SET created_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", third);
    // Corrupt dimensions must not cause buffer construction failures or prefix comparison.
    direct.prepare("UPDATE doc_chunks SET embedding = ?, embedding_model = ?, embedding_dimensions = ? WHERE id = ?")
      .run(Buffer.alloc(3), "fixture-384", 384, 1);
    direct.close(); direct = undefined;
    memory = new MemoryStore(file);
    assert.equal(memory.pendingReviews("persist")[0].facts_done, 1);
    assert(memory.episodeCandidates("none", minilm, 12, "fixture-384").some((row) => row.id === third));
    assert(!memory.episodeCandidates("none", minilm, 12, "fixture-384").some((row) => row.id === second));
    assert.equal(memory.docCandidates("synonym", minilm, null, 4, "fixture-384").length, 0);
    memory.archiveStaleEpisodes(90);
    assert(!memory.episodeCandidates("third", null).some((row) => row.id === third));
    memory.vecAvailable = false;
    assert(!memory.allEpisodesWithEmbeddings("fixture-384").some((row) => row.id === third));
    const malformedDoc = memory.addDocument("Rollback source", "fixture", 1);
    memory.addDocChunk(malformedDoc, 0, "rollback lexical passage", null);
    memory.close(); memory = undefined;
    direct = new DatabaseSync(file);
    assert.equal((direct.prepare("SELECT COUNT(*) AS n FROM fts_facts").get() as { n: number }).n, 1);
    assert.equal((direct.prepare("SELECT COUNT(*) AS n FROM fts_knowledge").get() as { n: number }).n, 1);
    assert.equal((direct.prepare("SELECT COUNT(*) AS n FROM fts_doc_chunks").get() as { n: number }).n, 2);
    direct.close(); direct = undefined;
    memory = new MemoryStore(file);
    direct = new DatabaseSync(file);
    direct.exec("DROP TABLE fts_doc_chunks");
    direct.close(); direct = undefined;
    assert.equal(memory.docCandidates("rollback", null)[0].docId, malformedDoc, "runtime FTS failure falls back to canonical lexical text");
    assert.throws(() => memory!.deleteDocument(malformedDoc));
    assert(memory.getDocument(malformedDoc), "failed index deletion must roll back source deletion");
    memory.close(); memory = undefined;
    memory = new MemoryStore(file);
    assert(memory.deleteDocument(malformedDoc), "reopen recreates/reconciles the optional FTS index");
    assert.equal(memory.docCandidates("rollback", null).length, 0);
    memory.close(); memory = undefined;
  } finally {
    memory?.close(); direct?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

await check("shared embedding client validates mocked responses and records provenance", async () => {
  const original = globalThis.fetch;
  const response = (body: unknown): void => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 200 }); };
  try {
    response({ embeddings: [[1, 0, 0]] });
    assert.equal(embeddingMetadata(await embedText("synthetic", { model }))?.model, model);
    await assert.rejects(() => embedText("synthetic", { model: "all-minilm:l6-v2" }), /dimension mismatch/);
    response({ embeddings: [["1", 0, 0]] });
    await assert.rejects(() => embedText("synthetic", { model }), /invalid response/);
    response({ embeddings: [[0, 0, 0]] });
    await assert.rejects(() => embedText("synthetic", { model }), /invalid norm/);
    response({ embeddings: [[1, 0, 0]], model: "other" });
    await assert.rejects(() => embedText("synthetic", { model }), /model mismatch/);
    response({ embeddings: [[1, 0, 0], [1, 0, 0]] });
    await assert.rejects(() => embedText("synthetic", { model }), /exactly one/);
  } finally { globalThis.fetch = original; }
});

console.log(`${passed} storage regression groups passed; no production databases or network used.`);
