import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTaskEngine } from "../src/agent/engine.js";
import { TaskStore } from "../src/agent/taskStore.js";
import { MemoryStore } from "../src/memory.js";
import { clearTools, registerTool, configureTools } from "../src/tools/registry.js";
import type { streamChat, ChatStats } from "../src/ollama.js";

const stats: ChatStats = { loadMs: 0, promptTokens: 0, evalTokens: 1, evalTps: 1, firstTokenMs: 1, totalMs: 1 };
const temp = fs.mkdtempSync(path.resolve(os.tmpdir(), "priya-engine-"));
const storePath = path.resolve(temp, "tasks.db");
if (!storePath.startsWith(temp + path.sep)) throw new Error("fixture escaped its directory");
configureTools({ timeoutMs: 1000 });
clearTools();
let shellCalls = 0;
let shellMode: "fail-once" | "always-fail" = "fail-once";
registerTool({ name: "runPowerShell", description: "fixture shell", argsSchema: "{}",
  run: async () => { shellCalls++; return shellMode === "always-fail" || shellCalls === 1 ? "ERROR: build failed" : "Exit code: 0"; } });
let sends = 0;
registerTool({ name: "notifyMeOnWhatsApp", description: "fixture send", argsSchema: "{}",
  run: async () => { sends++; return "WhatsApp accepted the notification to the owner."; },
  prepare: async () => ({ preview: "Send: fixture text", approval: "whatsapp-risky" as const, execute: async () => { sends++; return "sent"; } }) });

const memory = new MemoryStore(":memory:");
const tasks = new TaskStore(storePath);
let plannerCalls = 0;
let script: string[] = [];
let plannerGate: (() => void) | null = null;
let gateActive = false;
const chat: typeof streamChat = async (_messages, handlers, opts) => {
  if (opts?.format) {
    plannerCalls++;
    if (gateActive) await new Promise<void>((resolve) => { plannerGate = resolve; });
    handlers.onDelta(JSON.stringify({ title: "Fixture build fix", steps: ["runPowerShell the build", "patchFile the source", "verify with runPowerShell"] }));
    return stats;
  }
  handlers.onDelta(script.shift() ?? "Plain fixture reply.");
  return stats;
};
// Deterministic bag-of-words embedder: identical questions are perfectly similar.
const embed = async (text: string): Promise<Float32Array> => {
  const out = new Float32Array(384);
  for (const term of text.toLowerCase().split(/\W+/).filter(Boolean)) {
    let hash = 0;
    for (const character of term) hash = (hash * 31 + character.charCodeAt(0)) % 384;
    out[hash] += 1;
  }
  return out;
};
const engine = createTaskEngine({ memory, tasks, channel: "whatsapp", log: () => {}, chat, embed, maxComputerSteps: 3,
  screenshot: async () => "fixture screenshot",
  observe: async () => "Fixture visual: ok" });
const learnedCount = (): number => memory.listStrategies(500).filter((row) => String(row.source) === "learned").length;
try {
  memory.addStrategy({ trigger: "fix build errors", body: "Run build; patch; rerun.", source: "seed" });
  const nonTask = await engine.start([{ role: "user", content: "hello there" }], "hello there");
  assert.equal(nonTask.reply, "Plain fixture reply."); assert.equal(plannerCalls, 0);
  assert.equal(tasks.list().length, 0, "chatter never creates task rows");

  // Owner phrasings that must enter the planned path. "list my …" previously
  // slipped through the gate and became an unplanned one-shot guess. Uses a
  // throwaway store so these probe tasks stay out of the assertions below.
  const gateEngine = createTaskEngine({ memory, tasks: new TaskStore(":memory:"), channel: "browser", log: () => {}, chat, embed, maxComputerSteps: 3,
    screenshot: async () => "fixture screenshot", observe: async () => "Fixture visual: ok" });
  for (const request of ["list my downloads folder", "show me the files in my documents", "check my downloads for big files"]) {
    const before = plannerCalls;
    script = ["Fixture listing reply."];
    await gateEngine.start([{ role: "user", content: request }], request);
    assert.equal(plannerCalls, before + 1, `"${request}" must be planned`);
    gateEngine.clear();
  }

  plannerCalls = 0; // the gate probes above used this counter; restart the count for the main task

  script = ['[TOOL: runPowerShell {"command":"npm run build"}]', '[TOOL: runPowerShell {"command":"npm run build"}]', "The build now passes with exit code 0."];
  const done = await engine.start([{ role: "user", content: "fix the build errors in my project" }], "fix the build errors in my project");
  assert.equal(done.reply, "The build now passes with exit code 0.");
  assert.equal(plannerCalls, 1); assert.equal(shellCalls, 2, "failed tool ran once, bounded re-plan reran it");
  const finished = tasks.list()[0];
  assert.equal(finished.status, "done"); assert.equal(finished.plan.length, 3); assert.equal(finished.stepIndex, 2);
  assert.equal(finished.actions.length, 2, "executed actions are tracked on the task row");
  assert.ok(finished.strategyIds.length >= 1, "matching strategy was consulted");
  assert.equal(memory.listStrategies(10).find((row) => Number(row.id) === finished.strategyIds[0])?.success_count, 1);
  assert.equal(learnedCount(), 1, "verified two-action success is distilled into a learned strategy");
  assert.match(memory.listStrategies(500).find((row) => String(row.source) === "learned")!.body, /runPowerShell/);
  const trajectories = tasks.listTrajectories(10);
  assert.equal(trajectories.length, 1); assert.equal(trajectories[0].outcome, "success");
  assert.equal(trajectories[0].channel, "whatsapp"); assert.equal(trajectories[0].actions.length, 2);

  // An identical rerun reinforces instead of duplicating the learned template.
  script = ['[TOOL: runPowerShell {"command":"npm run build"}]', "The build now passes with exit code 0."];
  shellMode = "fail-once";
  await engine.start([{ role: "user", content: "fix the build errors in my project" }], "fix the build errors in my project");
  assert.equal(learnedCount(), 1, "near-duplicate success does not create a second template");

  script = ['[TOOL: notifyMeOnWhatsApp {"text":"hi"}]'];
  const offered = await engine.start([{ role: "user", content: "send me a notification" }], "send me a notification");
  assert.ok(offered.pending); assert.equal(sends, 0);
  const row = tasks.list()[0]; assert.equal(row.status, "awaiting_approval");
  script = ["Notification delivered fixture."];
  const executed = await offered.pending.action.execute();
  const resumed = await engine.resume(executed);
  assert.equal(resumed.reply, "Notification delivered fixture."); assert.equal(sends, 1);
  assert.equal(tasks.list()[0].status, "done");
  assert.equal(learnedCount(), 1, "single-action tasks teach nothing");

  engine.clear();
  shellMode = "always-fail";
  const before = shellCalls;
  script = ['[TOOL: runPowerShell {"command":"npm run build"}]', '[TOOL: runPowerShell {"command":"npm run build"}]', '[TOOL: runPowerShell {"command":"npm run build"}]'];
  const failed = await engine.start([{ role: "user", content: "fix the build errors" }], "fix the build errors");
  assert.match(failed.reply, /ERROR/); assert.equal(shellCalls - before, 2, "one tolerated retry, then an honest stop");
  assert.equal(tasks.list()[0].status, "failed");
  assert.equal(learnedCount(), 1, "failed tasks teach nothing");

  // Restart recovery: paused row resumes from its persisted plan.
  const pausedId = tasks.create({ title: "Interrupted", question: "fix the build", plan: ["run build"], systemPrompt: "Fixture system.", strategyIds: [] });
  tasks.update(pausedId, { status: "paused", stepIndex: 0, observation: "runPowerShell: ERROR" });
  script = ["Task continued and finished."];
  const resumed2 = await engine.resumeLatest();
  assert.equal(resumed2?.reply, "Task continued and finished.");
  assert.equal(tasks.get(pausedId)?.status, "done");
  assert.equal(await engine.resumeLatest().then((value) => value, () => "none"), null);

  // Cross-engine FIFO: a queued task waits for the running one instead of running in parallel.
  const engine2 = createTaskEngine({ memory, tasks, channel: "browser", log: () => {}, chat, embed, maxComputerSteps: 3 });
  gateActive = true;
  const plannerBefore = plannerCalls;
  script = ["First task finished."];
  let firstDone = false;
  const first = engine.start([{ role: "user", content: "fix the build errors in my project" }], "fix the build errors in my project")
    .then((result) => { firstDone = true; return result; });
  for (let i = 0; i < 200 && !plannerGate; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(plannerGate, "first task reached its planner");
  script.push("Second task finished.");
  let secondDone = false;
  const second = engine2.start([{ role: "user", content: "organize my files" }], "organize my files")
    .then((result) => { secondDone = true; return result; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(secondDone, false, "second task waits on the FIFO chain");
  assert.equal(plannerCalls, plannerBefore + 1, "queued task has not planned yet");
  gateActive = false;
  plannerGate!();
  const firstResult = await first; assert.equal(firstDone, true);
  const secondResult = await second; assert.equal(secondDone, true);
  assert.equal(firstResult.reply, "First task finished.");
  assert.equal(secondResult.reply, "Second task finished.");
  engine2.clear();

  // Regression: when the planner returns nothing usable and the plain loop
  // raises an approval, the runner must stay reachable so the approval can
  // resume. This used to crash with "reading 'signal' of undefined".
  {
    let invalidPlanner = false;
    const failingPlanner: typeof streamChat = async (_messages, handlers, opts) => {
      if (opts?.format) { handlers.onDelta("not valid json"); return stats; }
      handlers.onDelta(script.shift() ?? "Plain fixture reply.");
      return stats;
    };
    const engine3 = createTaskEngine({ memory, tasks: new TaskStore(":memory:"), channel: "browser", log: () => {},
      chat: failingPlanner, embed, maxComputerSteps: 3 });
    invalidPlanner = true;
    script = ['[TOOL: notifyMeOnWhatsApp {"text":"fixture"}]'];
    const offered = await engine3.start([{ role: "user", content: "notify me about the build" }], "notify me about the build");
    assert.ok(offered.pending, "the fallback loop can still raise an approval");
    assert.ok(engine3.turn, "the pending turn is reachable for resuming");
    script = ["Approved and finished."];
    const resumed = await engine3.resume("sent");
    assert.equal(resumed.reply, "Approved and finished.");
    assert.equal(engine3.turn, undefined, "the fallback task is closed when it finishes");
    engine3.clear();
    void invalidPlanner;
  }

  engine.clear();
  const busy = engine.start([{ role: "user", content: "fix build" }], "fix build");
  await assert.rejects(engine.start([{ role: "user", content: "other" }], "other"), /active/);
  engine.clear(); await busy.catch(() => {});
  console.log("PASS task engine: intent gating, planned tasks, bounded re-plan, YES/NO pause-resume, restart recovery, learned strategies with dedupe, cross-engine FIFO queue");
} finally {
  engine.clear(); memory.close(); tasks.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
