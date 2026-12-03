import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "priya-review-tests-"));
process.env.PRIYA_DATA_DIR = path.join(temporary, "data");
process.env.PRIYA_BACKUPS_DIR = path.join(temporary, "backups");
fs.mkdirSync(process.env.PRIYA_DATA_DIR);
const { MemoryStore } = await import("../src/memory.js");
const { createReviewWorker } = await import("../src/review.js");
const { extractAndStore } = await import("../src/extract.js");
const { researchTopic } = await import("../src/research.js");
const { consolidateMemory } = await import("../src/consolidate.js");
const { dataRoot, backupsRoot } = await import("../src/config.js");
const gateway = fileURLToPath(new URL("..", import.meta.url));
const originalFetch = globalThis.fetch;
const quiet = (): void => {};
let passed = 0;
let databaseNumber = 0;
const stores = new Set<InstanceType<typeof MemoryStore>>();
const workers = new Set<ReturnType<typeof createReviewWorker>>();

async function waitFor(test: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function store(): InstanceType<typeof MemoryStore> {
  const memory = new MemoryStore(path.join(temporary, `review-${++databaseNumber}.db`));
  stores.add(memory);
  return memory;
}

function worker(memory: InstanceType<typeof MemoryStore>, retryMs = 20) {
  const service = createReviewWorker(memory, quiet, { idleMs: 0, pollMs: 5, retryMs });
  workers.add(service);
  return service;
}

function completion(text: string): Response {
  return new Response([
    JSON.stringify({ message: { content: text.slice(0, 3) } }),
    JSON.stringify({ message: { content: text.slice(3) } }),
    JSON.stringify({ done: true, eval_count: 10, eval_duration: 1_000_000 }),
    "",
  ].join("\n"), { status: 200 });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function mockModel(options: {
  facts?: string;
  diary?: string;
  malformedFacts?: number;
  malformedDiary?: number;
  gate?: ReturnType<typeof deferred>;
  gateAt?: "facts" | "embed";
} = {}) {
  const calls = { facts: 0, diary: 0, embed: 0 };
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.endsWith("/api/embed")) {
      calls.embed++;
      if (options.gateAt === "embed") await options.gate?.promise;
      return Response.json({ embeddings: [Array.from({ length: 384 }, (_, i) => i === 0 ? 1 : 0)] });
    }
    assert.ok(url.endsWith("/api/chat"), `unexpected network access: ${url}`);
    if (body.format?.properties?.facts) {
      calls.facts++;
      if (options.gateAt === "facts") await options.gate?.promise;
      return completion(calls.facts <= (options.malformedFacts ?? 0) ? "not JSON" : options.facts ??
        JSON.stringify({ facts: [{ category: "like", fact: "Owner likes lunar geology", importance: 0.8, confidence: 0.9 }] }));
    }
    assert.ok(body.format?.properties?.summary);
    calls.diary++;
    return completion(calls.diary <= (options.malformedDiary ?? 0) ? "not JSON" :
      JSON.stringify({ summary: options.diary ?? "Discussed lunar geology." }));
  }) as typeof fetch;
  return calls;
}

async function test(name: string, run: () => Promise<void> | void): Promise<void> {
  await run();
  passed++;
  console.log(`PASS ${name}`);
}

try {
  await test("durable startup recovery and no duplicate replay", async () => {
    const memory = store();
    memory.enqueueReview("recovery", { user: "I like lunar geology", assistant: "Tell me more" });
    const calls = mockModel();
    const first = worker(memory);
    first.start();
    await waitFor(() => memory.pendingReviews().length === 0, "recovered review");
    await first.shutdown();
    const second = worker(memory);
    second.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await second.shutdown();
    assert.equal(memory.listActive().length, 1);
    assert.equal(memory.listRecentEpisodes().length, 1);
    assert.deepEqual(calls, { facts: 1, diary: 1, embed: 1 });
  });

  await test("malformed facts retry; valid empty stages delete raw exchanges", async () => {
    const memory = store();
    memory.enqueueReview("empty", { user: "Hello", assistant: "Hello" });
    const calls = mockModel({ malformedFacts: 1, facts: '{"facts":[]}', diary: "" });
    const service = worker(memory);
    service.start();
    await waitFor(() => memory.pendingReviews().length === 0, "empty stage retry");
    await service.shutdown();
    assert.equal(calls.facts, 2);
    assert.equal(calls.diary, 1);
    assert.equal(calls.embed, 0);
    assert.equal(memory.listActive().length, 0);
    assert.equal(memory.listRecentEpisodes().length, 0);
  });

  await test("reopen retries only failed diary stage", async () => {
    const file = path.join(temporary, "reopen.db");
    const firstMemory = new MemoryStore(file);
    stores.add(firstMemory);
    firstMemory.enqueueReview("reopen", { user: "Lunar geology", assistant: "Interesting" });
    const calls = mockModel({ malformedDiary: 1 });
    const first = worker(firstMemory, 2_000);
    first.start();
    await waitFor(() => calls.diary === 1 && firstMemory.pendingReviews()[0]?.facts_done === 1, "diary failure");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await first.shutdown();
    assert.equal(firstMemory.pendingReviews()[0].episode_done, 0);
    firstMemory.close();
    stores.delete(firstMemory);
    const memory = new MemoryStore(file);
    stores.add(memory);
    const next = worker(memory);
    next.start();
    await waitFor(() => memory.pendingReviews().length === 0, "reopened diary retry");
    await next.shutdown();
    assert.deepEqual(calls, { facts: 1, diary: 2, embed: 1 });
    assert.equal(memory.listActive().length, 1);
    assert.equal(memory.listRecentEpisodes().length, 1);
  });

  for (const stage of ["facts", "episode"] as const) {
    await test(`${stage} insertion and stage marker roll back together`, async () => {
      const memory = store();
      memory.enqueueReview(stage, { user: "Lunar geology", assistant: "Interesting" });
      const calls = mockModel();
      const mark = memory.markReviewStage.bind(memory);
      let failed = false;
      memory.markReviewStage = (ids, currentStage) => {
        if (!failed && currentStage === stage) { failed = true; throw new Error("simulated crash before stage marker"); }
        mark(ids, currentStage);
      };
      const service = worker(memory, 100);
      service.start();
      await waitFor(() => failed, "marker failure");
      assert.equal(stage === "facts" ? memory.listActive().length : memory.listRecentEpisodes().length, 0);
      assert.equal(memory.pendingReviews()[0][stage === "facts" ? "facts_done" : "episode_done"], 0);
      await waitFor(() => memory.pendingReviews().length === 0, "marker retry");
      await service.shutdown();
      assert.equal(memory.listActive().length, 1);
      assert.equal(memory.listRecentEpisodes().length, 1);
      assert.equal(calls.facts, stage === "facts" ? 2 : 1);
      assert.equal(calls.diary, stage === "episode" ? 2 : 1);
    });
  }

  for (const gateAt of ["facts", "embed"] as const) {
    await test(`forget during in-flight ${gateAt} prevents late writes`, async () => {
      const memory = store();
      memory.enqueueReview("forget", { user: "Lunar geology", assistant: "Interesting" });
      const gate = deferred();
      const calls = mockModel({ gate, gateAt });
      const service = worker(memory);
      service.start();
      await waitFor(() => calls[gateAt] > 0, "in-flight request");
      service.cancel("forget");
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await service.shutdown();
      assert.equal(memory.pendingReviews().length, 0);
      assert.equal(memory.listActive().length, gateAt === "facts" ? 0 : 1);
      assert.equal(memory.listRecentEpisodes().length, 0);
    });
  }

  await test("shutdown is immediate and preserves queue without late writes", async () => {
    const memory = store();
    memory.enqueueReview("shutdown", { user: "Lunar geology", assistant: "Interesting" });
    const gate = deferred();
    const calls = mockModel({ gate, gateAt: "facts" });
    const service = worker(memory);
    service.start();
    await waitFor(() => calls.facts === 1, "shutdown in-flight request");
    await service.shutdown();
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(memory.pendingReviews().length, 1);
    assert.equal(memory.listActive().length, 0);
    const next = worker(memory);
    next.start();
    await waitFor(() => memory.pendingReviews().length === 0, "post-shutdown recovery");
    await next.shutdown();
    assert.equal(memory.listActive().length, 1);
  });

  await test("busy gate defers commits and resumes safely", async () => {
    const memory = store();
    memory.enqueueReview("paused", { user: "Lunar geology", assistant: "Interesting" });
    const gate = deferred();
    const calls = mockModel({ gate, gateAt: "facts" });
    let busy = true;
    const service = createReviewWorker(memory, quiet, { idleMs: 0, pollMs: 5, isBusy: () => busy });
    workers.add(service);
    service.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.facts, 0);
    busy = false;
    await waitFor(() => calls.facts === 1, "busy gate start");
    service.setPaused(true);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(memory.listActive().length, 0);
    service.setPaused(false);
    await waitFor(() => memory.pendingReviews().length === 0, "paused retry");
    await service.shutdown();
    assert.equal(memory.listActive().length, 1);
  });

  await test("bounded batches keep recovered stage flags separate", async () => {
    const memory = store();
    const recovered = memory.enqueueReview("batch", { user: "Old chunk", assistant: "Old reply" });
    memory.markReviewStage([recovered], "facts");
    for (let i = 0; i < 9; i++) memory.enqueueReview("batch", { user: `New chunk ${i}`, assistant: "New reply" });
    const calls = mockModel({ facts: '{"facts":[]}' });
    const service = worker(memory);
    service.start();
    await waitFor(() => memory.pendingReviews().length === 0, "bounded batches");
    await service.shutdown();
    assert.equal(calls.facts, 2);
    assert.equal(calls.diary, 3);
    assert.equal(memory.listRecentEpisodes().length, 3);
  });

  await test("completed stages recover by deleting queue without regenerating", async () => {
    const memory = store();
    const id = memory.enqueueReview("finalize", { user: "Old completed exchange", assistant: "Old reply" });
    memory.markReviewStage([id], "facts");
    memory.markReviewStage([id], "episode");
    const calls = mockModel();
    const service = worker(memory);
    service.start();
    await waitFor(() => memory.pendingReviews().length === 0, "finalization recovery");
    await service.shutdown();
    assert.deepEqual(calls, { facts: 0, diary: 0, embed: 0 });
  });

  await test("competing workers cannot insert the same stages twice", async () => {
    const memory = store();
    memory.enqueueReview("competing", { user: "Lunar geology", assistant: "Interesting" });
    const gate = deferred();
    const calls = mockModel({ gate, gateAt: "facts" });
    const first = worker(memory);
    const second = worker(memory);
    first.start();
    second.start();
    await waitFor(() => calls.facts === 2, "competing extraction requests");
    gate.resolve();
    await waitFor(() => memory.pendingReviews().length === 0, "competing review completion");
    await first.shutdown();
    await second.shutdown();
    assert.equal(memory.listActive().length, 1);
    assert.equal(memory.listRecentEpisodes().length, 1);
  });

  await test("enqueue by ID and schedule use idle delay and notify once", async () => {
    const memory = store();
    const id = memory.enqueueReview("idle", { user: "Lunar geology", assistant: "Interesting" });
    const calls = mockModel();
    let notified = 0;
    const service = createReviewWorker(memory, quiet, { idleMs: 50, pollMs: 5 });
    workers.add(service);
    service.enqueue(id, (result) => { notified++; assert.deepEqual(result.ids, [id]); });
    service.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.facts, 0);
    service.schedule("idle");
    await waitFor(() => memory.pendingReviews().length === 0, "scheduled review");
    await service.shutdown();
    assert.equal(notified, 1);
  });

  await test("standalone extraction rolls back multiple fact writes", async () => {
    const memory = store();
    mockModel({ facts: JSON.stringify({ facts: [
      { category: "like", fact: "Owner likes lunar geology", importance: 0.8, confidence: 0.9 },
      { category: "goal", fact: "Owner wants to learn piano", importance: 0.8, confidence: 0.9 },
    ] }) });
    const create = memory.create.bind(memory);
    let calls = 0;
    memory.create = (input) => { if (++calls === 2) throw new Error("simulated insert failure"); return create(input); };
    await assert.rejects(extractAndStore(memory, [{ user: "Test", assistant: "Reply" }], quiet), /simulated insert failure/);
    assert.equal(memory.listActive().length, 0);
  });

  await test("standalone canWrite guard discards an in-flight extraction", async () => {
    const memory = store();
    const gate = deferred();
    const calls = mockModel({ gate, gateAt: "facts" });
    let current = true;
    const pending = extractAndStore(memory, [{ user: "Lunar geology", assistant: "Interesting" }], quiet, { canWrite: () => current });
    await waitFor(() => calls.facts === 1, "standalone guarded extraction");
    current = false;
    gate.resolve();
    assert.deepEqual(await pending, { added: [], superseded: 0, skipped: 0 });
    assert.equal(memory.listActive().length, 0);
  });

  const synthesis = "Orbital findings: compare impact craters. Check sample ages before drawing conclusions. [1] [6]";
  const urls = Array.from({ length: 6 }, (_, i) => `https://example.org/source-${i + 1}?context=${"x".repeat(100)}`);
  let noteInput = "";
  let noteCalls = 0;
  function mockResearch(answer = synthesis, note = '{"note":"Compare crater and sample evidence."}') {
    noteCalls = 0;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://lite.duckduckgo.com/")) {
        return new Response(urls.map((source, i) => `<a class="result-link" href="${source}">Source ${i + 1}</a><td class="result-snippet">Evidence ${i + 1}</td>`).join(""));
      }
      assert.ok(url.endsWith("/api/chat"), `unexpected research access: ${url}`);
      const body = JSON.parse(String(init?.body));
      if (body.format?.properties?.note) {
        noteCalls++;
        noteInput = body.messages.at(-1).content;
        return completion(note);
      }
      return completion(answer);
    }) as typeof fetch;
  }

  await test("research note receives full streamed synthesis and preserves every URL", async () => {
    const memory = store();
    mockResearch();
    let streamed = "";
    const result = await researchTopic(memory, "Lunar geology", { onDelta: (text) => { streamed += text; } }, quiet);
    assert.equal(result.answer, synthesis);
    assert.equal(streamed, synthesis);
    assert.ok(noteInput.includes(synthesis));
    assert.equal(result.sources, urls.join(" | "));
    assert.equal(result.resultCount, 6);
    assert.equal(memory.listRecentKnowledge()[0].sources, result.sources);
  });

  for (const [name, answer, note] of [
    ["empty synthesis", " ", '{"note":"Not used"}'],
    ["empty note", synthesis, '{"note":" "}'],
    ["malformed note", synthesis, "not JSON"],
  ]) {
    await test(`research ${name} cannot create a placeholder memory`, async () => {
      const memory = store();
      mockResearch(answer, note);
      await assert.rejects(researchTopic(memory, "Lunar geology", { onDelta: quiet }, quiet));
      assert.equal(memory.listRecentKnowledge().length, 0);
      if (name === "empty synthesis") assert.equal(noteCalls, 0);
    });
  }

  await test("backup originals, restore relocation, repeat failure and stale WAL isolation", () => {
    const memory = new MemoryStore(path.join(dataRoot, "priya.db"));
    stores.add(memory);
    const documents = path.join(dataRoot, "documents");
    const exports = path.join(dataRoot, "exports");
    fs.mkdirSync(documents);
    fs.mkdirSync(exports);
    const original = path.join(documents, "owner's lesson.txt");
    fs.writeFileSync(original, "Original lesson bytes");
    fs.writeFileSync(path.join(exports, "notes.txt"), "Export bytes");
    memory.addDocument("Owner's lesson", original, 0);
    fs.mkdirSync(path.join(backupsRoot, "2000-01-01"), { recursive: true });
    fs.writeFileSync(path.join(backupsRoot, "2000-01-01", "sentinel"), "old isolated fixture");
    const result = consolidateMemory(memory, quiet);
    assert.ok(result.backupPath);
    const snapshot = result.backupPath!;
    assert.equal(fs.readFileSync(path.join(snapshot, "documents", "owner's lesson.txt"), "utf8"), "Original lesson bytes");
    assert.equal(fs.existsSync(path.join(backupsRoot, "2000-01-01")), false);
    fs.mkdirSync(path.join(backupsRoot, "2000-01-01"));
    fs.writeFileSync(path.join(backupsRoot, "2000-01-01", "sentinel"), "keep on failed checkpoint");
    const checkpoint = memory.checkpoint.bind(memory);
    memory.checkpoint = () => { throw new Error("simulated checkpoint failure"); };
    assert.equal(consolidateMemory(memory, quiet).backupPath, null);
    assert.equal(fs.existsSync(path.join(backupsRoot, "2000-01-01", "sentinel")), true);
    assert.equal(fs.readFileSync(path.join(snapshot, "documents", "owner's lesson.txt"), "utf8"), "Original lesson bytes");
    memory.checkpoint = checkpoint;
    const copyFile = fs.copyFileSync;
    try {
      fs.copyFileSync = ((source, destination, ...rest) => {
        if (String(source).endsWith("owner's lesson.txt")) throw new Error("simulated original-copy failure");
        return copyFile(source, destination, ...rest);
      }) as typeof fs.copyFileSync;
      assert.equal(consolidateMemory(memory, quiet).backupPath, null);
    } finally {
      fs.copyFileSync = copyFile;
    }
    assert.equal(fs.readFileSync(path.join(snapshot, "documents", "owner's lesson.txt"), "utf8"), "Original lesson bytes");
    assert.equal(fs.existsSync(path.join(backupsRoot, "2000-01-01", "sentinel")), true);
    const copy = path.join(temporary, "restored copy");
    fs.mkdirSync(copy);
    fs.writeFileSync(path.join(copy, "priya.db-wal"), "stale WAL from replaced database");
    const command = [path.join(gateway, "node_modules", "tsx", "dist", "cli.mjs"), path.join(gateway, "scripts", "restore-backup.mjs")];
    const restored = spawnSync(process.execPath, [...command, path.basename(snapshot), "--to", copy], { encoding: "utf8", env: process.env });
    assert.equal(restored.status, 0, `${restored.stdout}\n${restored.stderr}`);
    assert.equal(fs.existsSync(path.join(copy, "priya.db-wal")), false);
    const db = new DatabaseSync(path.join(copy, "priya.db"));
    const restoredRow = db.prepare("SELECT file FROM documents").get() as { file: string };
    db.close();
    assert.equal(restoredRow.file, path.join(copy, "documents", "owner's lesson.txt"));
    assert.equal(fs.readFileSync(restoredRow.file, "utf8"), "Original lesson bytes");
    const snapshotDb = new DatabaseSync(path.join(snapshot, "priya.db"), { readOnly: true });
    assert.equal((snapshotDb.prepare("SELECT file FROM documents").get() as { file: string }).file, original);
    snapshotDb.close();
    const before = fs.readFileSync(path.join(copy, "priya.db"));
    fs.unlinkSync(path.join(snapshot, "documents", "owner's lesson.txt"));
    const broken = spawnSync(process.execPath, [...command, path.basename(snapshot), "--to", copy], { encoding: "utf8", env: process.env });
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /missing the original/);
    assert.deepEqual(fs.readFileSync(path.join(copy, "priya.db")), before);
    assert.equal(fs.readFileSync(restoredRow.file, "utf8"), "Original lesson bytes");
    const invalid = spawnSync(process.execPath, [...command, "--to"], { encoding: "utf8", env: process.env });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /requires a destination/);
  });

  console.log(`review/research/backup tests: ${passed} passed; no external requests or owner data used`);
} finally {
  for (const service of workers) await service.shutdown();
  globalThis.fetch = originalFetch;
  for (const memory of stores) memory.close();
  fs.rmSync(temporary, { recursive: true, force: true });
}
