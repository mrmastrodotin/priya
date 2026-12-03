import assert from "node:assert/strict";
import { createTurnRunner } from "../src/agent/turn.js";
import { createSelfApprovals } from "../src/tools/approvals.js";
import { clearTools, configureTools, registerTool, type ToolExecutionContext } from "../src/tools/registry.js";
import { describeLocalImage } from "../src/agent/vision.js";
import type { streamChat } from "../src/ollama.js";

configureTools({ timeoutMs: 1000 }); clearTools();
let replies: string[] = [];
const chat: typeof streamChat = async (_messages, handlers) => {
  handlers.onDelta(replies.shift() ?? "Done fixture.");
  return { loadMs: 0, promptTokens: 0, evalTokens: 1, evalTps: 1, firstTokenMs: 1, totalMs: 1 };
};
let calls = 0; let inputs = 0;
const screenshot = async (context: ToolExecutionContext) => {
  const turn = context.turn!;
  if (turn.computerSteps >= turn.maxComputerSteps) throw new Error("Step cap");
  turn.computerSteps++; calls++;
  turn.observation = { filePath: "fixture.png", data: "Zml4dHVyZQ==", mimeType: "image/png", width: 100, height: 100, seen: false };
  return "Fixture screenshot";
};
registerTool({ name: "mcp.computer.computer", description: "fixture", argsSchema: "{}",
  requiresConfirmation: (args) => args.action !== "get_screenshot", run: async (_args, context) => screenshot(context!),
  prepare: async (_args, context) => {
    assert(context?.turn?.observation?.seen);
    const turn = context!.turn!;
    return { preview: "Fixture input", approval: "whatsapp-risky", execute: async (execution) => {
      assert.equal(execution?.turn, turn);
      if (turn.computerSteps >= turn.maxComputerSteps) throw new Error("Step cap");
      turn.computerSteps++; inputs++; turn.observation!.seen = false; return "Input fixture done";
    } };
  } });
const runner = createTurnRunner({ chat, screenshot, observe: async () => "Valid visual fixture", maxComputerSteps: 3 });
replies = ['[TOOL: mcp.computer.computer {"action":"left_click","coordinate":[1,1]}]', '[TOOL: mcp.computer.computer {"action":"left_click","coordinate":[2,2]}]', "Done fixture."];
const offered = await runner.start([{ role: "user", content: "Click fixture" }], "Click fixture");
assert(offered.pending); assert.equal(calls, 1); assert.equal(inputs, 0); assert.equal(runner.turn?.computerSteps, 1);
const turn = runner.turn!;
const lane = createSelfApprovals({ connected: true, sendMessage: async () => {} });
await lane.propose(offered.pending.tool, offered.pending.action, { context: { signal: turn.signal, turn }, onResult: async (value) => (await runner.resume(value)).reply });
assert.equal(await lane.confirm(Date.now() + 1), "Done fixture."); assert.equal(inputs, 1); assert.equal(turn.computerSteps, 2);

let cancelled = 0; let executed = 0;
let now = 100;
const messages: string[] = [];
const approval = createSelfApprovals({ connected: true, sendMessage: async (text) => { messages.push(text); } }, { ttlMs: 15, now: () => now });
const action = () => ({ preview: "exact fixture", execute: async () => { executed++; return "done"; }, release() {} });
await approval.propose("fixture", action(), { onCancel: () => { cancelled++; } });
assert.match(await approval.confirm(99), /ERROR/); now = 120;
assert.match(await approval.confirm(121), /ERROR/); assert.equal(executed, 0); assert.equal(cancelled, 1);
now = 200; await approval.propose("fixture", action()); assert.match(approval.deny(201), /Cancelled/); assert.equal(executed, 0);
await approval.propose("fixture", action()); await new Promise((resolve) => setTimeout(resolve, 25)); assert.equal(approval.current(), null);
assert(messages.some((text) => text.includes("expired")));

const visionChat: typeof streamChat = async (messages, handlers, options) => {
  assert.equal(messages.at(-1)?.images?.[0], "Zml4dHVyZQ=="); assert(options?.model); assert.equal(messages[0].content.includes("not an agent"), true);
  handlers.onDelta(JSON.stringify({ description: "Fixture visible button", targets: [{ label: "button", x: 5, y: 5 }] }));
  return { loadMs: 0, promptTokens: 0, evalTokens: 0, evalTps: 0, firstTokenMs: 0, totalMs: 0 };
};
const observation = await describeLocalImage({ data: "Zml4dHVyZQ==", mimeType: "image/png", width: 10, height: 10 }, "fixture", { signal: new AbortController().signal }, visionChat);
assert.equal(observation.targets[0].x, 5);
clearTools();
console.log("PASS resumable task, screenshot-first, retained step budget, YES/NO/expiry and local vision routing (fixtures only)");
