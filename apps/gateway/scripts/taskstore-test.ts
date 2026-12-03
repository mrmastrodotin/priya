import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TaskStore } from "../src/agent/taskStore.js";

const temp = fs.mkdtempSync(path.resolve(os.tmpdir(), "priya-taskstore-"));
const dbPath = path.resolve(temp, "tasks.db");
if (!dbPath.startsWith(temp + path.sep)) throw new Error("fixture escaped its directory");
try {
  // Simulate a Phase 1-era database without the actions column.
  const legacy = new DatabaseSync(dbPath);
  legacy.prepare(`CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, question TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running', plan TEXT NOT NULL DEFAULT '[]', step_index INTEGER NOT NULL DEFAULT 0,
    system_prompt TEXT NOT NULL DEFAULT '', observation TEXT NOT NULL DEFAULT '',
    strategy_ids TEXT NOT NULL DEFAULT '[]', result TEXT, error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`).run();
  legacy.close();
  const store = new TaskStore(dbPath);
  const id = store.create({ title: "Fixture", question: "fix the build", plan: ["run build", "verify"], systemPrompt: "sys", strategyIds: [3, 9] });
  store.update(id, { stepIndex: 2, observation: "runPowerShell: ok", actions: ['runPowerShell({"command":"npm run build"})', 'runPowerShell({"command":"npm run build"})'], status: "done", result: "Build passes" });
  const row = store.get(id)!;
  assert.equal(row.status, "done"); assert.equal(row.actions.length, 2); assert.deepEqual(row.plan, ["run build", "verify"]);
  assert.deepEqual(row.strategyIds, [3, 9]);
  assert.match(row.actions[0], /runPowerShell/);

  store.recordTrajectory({ taskId: id, channel: "whatsapp", question: "fix the build", title: "Fixture", plan: ["run build"],
    actions: row.actions, strategies: [3], outcome: "success", reply: "Build passes" });
  const trajectories = store.listTrajectories(10);
  assert.equal(trajectories.length, 1); assert.equal(trajectories[0].outcome, "success");
  assert.equal(trajectories[0].actions.length, 2); assert.equal(trajectories[0].channel, "whatsapp");
  assert.equal(store.listTrajectories(0).length, 1, "limit floor is one row");

  const pausedId = store.create({ title: "Paused", question: "organize files", plan: [], systemPrompt: "", strategyIds: [] });
  store.update(pausedId, { status: "paused" });
  assert.equal(store.latestActive()?.title, "Paused");
  assert.equal(store.markInterrupted(), 0, "already-paused rows are not re-marked");
  assert.equal(store.list(5).length, 2);

  store.close();
  console.log("PASS task store: legacy migration, action tracking, trajectories, active lookup, close guard");
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
