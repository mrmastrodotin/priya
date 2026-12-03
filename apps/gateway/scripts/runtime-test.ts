import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLifecycle } from "../src/runtime/lifecycle.js";
import { healthMessage, runtimeHealth } from "../src/runtime/health.js";

const temp = fs.mkdtempSync(path.resolve(os.tmpdir(), "priya-runtime-"));
const db = path.resolve(temp, "fixture.db");
if (!db.startsWith(temp + path.sep)) throw new Error("Invalid fixture path");
try {
  fs.writeFileSync(db, "abc"); fs.writeFileSync(db + "-wal", "12");
  const options = { flags: { FILES_ENABLED: true, SECRET_KEY: true }, databases: { fixture: db }, uptime: () => 123,
    memory: () => ({ rss: 1048576, heapUsed: 524288 }) };
  const health = await runtimeHealth(options);
  assert.deepEqual(health.flags, { FILES_ENABLED: true });
  assert.equal(health.databases[0].total, 5); assert.equal(health.uptimeSeconds, 123);
  const reply = await healthMessage(options);
  assert.match(reply, /RAM \(RSS\): 1.00 MiB/); assert.equal(reply.includes(db), false); assert.equal(reply.includes("SECRET_KEY"), false);
  let cleanup = 0; const exits: number[] = [];
  const lifecycle = createLifecycle({ cleanup: async () => { cleanup++; }, exit: (code) => { exits.push(code); } });
  const first = lifecycle.request(0); assert.equal(lifecycle.stopping, true); assert.equal(lifecycle.request(1), first);
  await first; assert.equal(cleanup, 1); assert.deepEqual(exits, [0]);
  const timeout = createLifecycle({ cleanup: async () => new Promise(() => {}), deadlineMs: 10, exit: (code) => { exits.push(code); } });
  await timeout.request(1); assert.deepEqual(exits, [0, 1]);
  let ipc = false;
  const runtime = createLifecycle({ cleanup: async () => {}, exit: () => { ipc = true; } });
  const detach = runtime.install(); process.emit("message", "shutdown");
  await new Promise((resolve) => setImmediate(resolve)); detach(); assert.equal(ipc, true);
  console.log("PASS runtime health redaction, DB totals, idempotent shutdown, deadline and Windows IPC shutdown");
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
