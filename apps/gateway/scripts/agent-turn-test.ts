import assert from "node:assert/strict";
import { createTurnRunner } from "../src/agent/turn.js";
import { createSelfApprovals } from "../src/tools/approvals.js";
import { clearTools, configureTools, registerTool, type ToolExecutionContext } from "../src/tools/registry.js";
import { describeLocalImage, locateControl, coordinateSpaceFor, toPixels } from "../src/agent/vision.js";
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

// The fixture model now reports a 0-1000 grid (measured on LFM3-VL), so a
// reported (500,500) must arrive as the image centre in pixels.
const visionChat: typeof streamChat = async (messages, handlers, options) => {
  assert.equal(messages.at(-1)?.images?.[0], "Zml4dHVyZQ=="); assert(options?.model);
  // The observer prompt must always forbid acting on its own.
  assert.ok(/not an agent|Do not execute or approve/.test(messages[0].content), "observer prompt forbids acting");
  handlers.onDelta(JSON.stringify({ description: "Fixture visible button", targets: [{ label: "button", x: 500, y: 500 }] }));
  return { loadMs: 0, promptTokens: 0, evalTokens: 0, evalTps: 0, firstTokenMs: 0, totalMs: 0 };
};
const observation = await describeLocalImage({ data: "Zml4dHVyZQ==", mimeType: "image/png", width: 400, height: 200 }, "fixture", { signal: new AbortController().signal }, visionChat);
assert.equal(observation.targets[0].x, 200, "normalized x maps to the image centre");
assert.equal(observation.targets[0].y, 100, "normalized y maps to the image centre");

// Coordinate-space mapping is explicit and overridable per model. The default
// comes from config (VISION_COORDINATE_SPACE may be pinned), so the inference
// rule itself is checked with the override argument cleared.
assert.equal(coordinateSpaceFor("hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M"), "normalized1000");
assert.equal(coordinateSpaceFor("anything", "auto"), "pixels", "an unknown model is assumed to report pixels");
assert.equal(coordinateSpaceFor("minicpm-v4.6:1b", "auto"), "pixels");
assert.equal(coordinateSpaceFor("anything", "pixels"), "pixels");
assert.equal(coordinateSpaceFor("anything", "normalized1000"), "normalized1000");
assert.deepEqual(toPixels({ x: 1000, y: 1000 }, "normalized1000", 1280, 720), { x: 1279, y: 719 }, "edges clamp inside the image");
assert.deepEqual(toPixels({ x: 375, y: 139 }, "normalized1000", 1280, 720), { x: 480, y: 100 }, "the measured search-box case");
// The owner's stated formula, as a permanent case:
// X = x/1000*W, Y = y/1000*H. On 1920x1080, (750,300) must become (1440,324).
assert.deepEqual(toPixels({ x: 750, y: 300 }, "normalized1000", 1920, 1080), { x: 1440, y: 324 });
assert.deepEqual(toPixels({ x: 0, y: 0 }, "normalized1000", 1920, 1080), { x: 0, y: 0 }, "the top-left corner stays the top-left corner");
// This owner machine reports 1536x864 logical at 125% DPI; a full-screen capture
// is 1920x1080 physical, so conversion follows the capture, not the DPI-scaled size.
assert.deepEqual(toPixels({ x: 500, y: 500 }, "normalized1000", 1920, 1080), { x: 960, y: 540 }, "screen centre");
// Pixel-space models must pass through untouched.
assert.deepEqual(toPixels({ x: 750, y: 300 }, "pixels", 1920, 1080), { x: 750, y: 300 }, "pixel reports are not rescaled");

// Single-target lookup returns a pixel point, and refuses an unbounded label.
const located = await locateControl({ data: "Zml4dHVyZQ==", mimeType: "image/png", width: 1000, height: 1000 }, "button", { signal: new AbortController().signal }, visionChat);
assert.deepEqual(located, { label: "button", x: 500, y: 500 });
await assert.rejects(locateControl({ data: "Zml4dHVyZQ==", mimeType: "image/png", width: 10, height: 10 }, "x".repeat(300), { signal: new AbortController().signal }, visionChat), /bounded/);

// A realistic enabled prompt (~9,900 chars) must still carry a tool result and
// continue to a second model turn. This previously threw on the first result.
{
  const sizes: number[] = [];
  const longChat: typeof streamChat = async (messages, handlers) => {
    sizes.push(messages.reduce((sum, message) => sum + message.content.length, 0));
    handlers.onDelta(replies.shift() ?? "Done fixture.");
    return { loadMs: 0, promptTokens: 0, evalTokens: 1, evalTps: 1, firstTokenMs: 1, totalMs: 1 };
  };
  let listings = 0;
  registerTool({ name: "listDirectory", description: "fixture listing", argsSchema: "{}",
    run: async () => { listings++; return JSON.stringify({ entries: Array.from({ length: 60 }, (_, index) => ({ path: `C:\\owner\\Downloads\\file-${index}.bin`, type: "file", bytes: 1000 - index })) }); } });
  const longRunner = createTurnRunner({ chat: longChat, maxSteps: 8, contextLimit: 14336 });
  replies = ['[TOOL: listDirectory {"dirPath": "C:\\\\owner\\\\Downloads"}]', "The 5 largest files are fixture-0.bin (1000 B) through fixture-4.bin (996 B)."];
  const question = "List my Downloads folder, sorted by size, and tell me the 5 largest files.";
  const listed = await longRunner.start([{ role: "system", content: "P".repeat(9910) }, { role: "user", content: question }], question);
  assert.equal(listings, 1, "the tool actually ran");
  assert.match(listed.reply, /largest files/);
  assert.equal(sizes.length, 2, "a second model turn happened after the tool result");
  assert.ok(sizes.every((size) => size <= 14336), `every prompt stays inside the budget (${sizes.join(", ")})`);
}

// A repeated identical successful call must not loop forever. Live runs showed
// a model re-launching an app it had already opened.
{
  let launches = 0;
  registerTool({ name: "openApplication", description: "fixture launcher", argsSchema: "{}",
    run: async () => { launches++; return "Launched Notepad."; } });
  const repeatChat: typeof streamChat = async (_messages, handlers) => {
    // The model keeps insisting on the same action.
    handlers.onDelta('[TOOL: openApplication {"appOrUrl":"Notepad"}]');
    return { loadMs: 0, promptTokens: 0, evalTokens: 1, evalTps: 1, firstTokenMs: 1, totalMs: 1 };
  };
  const repeatRunner = createTurnRunner({ chat: repeatChat, maxSteps: 12 });
  const question = "open notepad and type something";
  const repeatResult = await repeatRunner.start([{ role: "system", content: "sys" }, { role: "user", content: question }], question);
  assert.equal(launches, 1, "the action runs once, not repeatedly");
  assert.match(repeatResult.reply, /repeating|already completed/i, "it stops with an honest explanation");
}

clearTools();
console.log("PASS resumable task, screenshot-first, retained step budget, YES/NO/expiry, local vision routing and repeat-action loop guard (fixtures only)");
