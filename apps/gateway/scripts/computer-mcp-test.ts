import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createComputerMcp, type ComputerMcpClient } from "../src/computer/mcpClient.js";
import { ensureCaptureId } from "../src/computer/capture.js";
import { clearGrounding, issueGrounding } from "../src/computer/grounding.js";
import type { ToolDef, ToolExecutionContext } from "../src/tools/registry.js";

// All tool calls and transports are mocks; these fixtures contain no real desktop pixels.
const cwd = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixturePath = fileURLToPath(new URL("../src/computer/mcpClient.ts", import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "priya-computer-mcp-test-"));
const fakeEntry = path.join(temp, "mock-main.js");
await fs.copyFile(fixturePath, fakeEntry); // Never executed: transportFactory is always mocked.
const actionNames = ["key", "type", "mouse_move", "left_click", "left_click_drag", "right_click", "middle_click", "double_click", "scroll", "get_screenshot", "get_cursor_position"];
const nativeTool: Tool = {
  name: "computer", description: "Fixture computer tool",
  inputSchema: { type: "object", properties: { action: { type: "string", enum: actionNames }, coordinate: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, text: { type: "string" } }, required: ["action"], additionalProperties: false },
};
const futureTool: Tool = { name: "future_input", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } };

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(kind: string, data: Buffer): Buffer {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length, 0); bytes.write(kind, 4); data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}
function png(width = 64, height = 32): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.alloc((64 * 4 + 1) * 32))), chunk("IEND", Buffer.alloc(0))]);
}
function screenshot(bytes = png(), width = 64, height = 32) {
  return { content: [{ type: "text", text: JSON.stringify({ image_width: width, image_height: height }) }, { type: "image", mimeType: "image/png", data: bytes.toString("base64") }] };
}
function context(maxComputerSteps = 12): ToolExecutionContext {
  const signal = new AbortController().signal;
  return { signal, turn: { id: "fixture-turn", computerSteps: 0, maxComputerSteps, signal } };
}
const instances: Array<ReturnType<typeof createComputerMcp>> = [];
function harness(settings: {
  pages?: Array<{ tools: Tool[]; nextCursor?: string }>;
  call?: (params: Parameters<Client["callTool"]>[0]) => Promise<unknown>;
  connect?: () => Promise<void>;
  hangClose?: boolean;
  timeoutMs?: number;
  closeTimeoutMs?: number;
  requireConfirmation?: boolean;
  root?: string;
} = {}) {
  const calls: Array<Parameters<Client["callTool"]>[0]> = [];
  const pages: Array<Parameters<Client["listTools"]>[0]> = [];
  const registered: ToolDef[] = [];
  let connects = 0, closes = 0, transportCloses = 0;
  let spawn: ConstructorParameters<typeof StdioClientTransport>[0] | undefined;
  const transport: Transport = { start: async () => {}, send: async () => {}, close: async () => { transportCloses++; if (settings.hangClose) await new Promise(() => {}); } };
  const mock = {
    connect: async () => { connects++; await settings.connect?.(); },
    listTools: async (params: Parameters<Client["listTools"]>[0]) => { pages.push(params); return (settings.pages ?? [{ tools: [nativeTool] }])[pages.length - 1] ?? { tools: [] }; },
    callTool: async (params: Parameters<Client["callTool"]>[0], _schema: unknown, request: { signal?: AbortSignal }) => {
      assert.ok(request.signal); request.signal.throwIfAborted(); calls.push(params);
      if (settings.call) return settings.call(params);
      if (params.arguments?.action === "get_screenshot") return screenshot();
      if (params.arguments?.action === "get_cursor_position") return { content: [{ type: "text", text: '{"x":12,"y":20}' }] };
      return { content: [{ type: "text", text: '{"ok":true}' }] };
    },
    close: async () => { closes++; if (settings.hangClose) await new Promise(() => {}); },
  } as unknown as ComputerMcpClient;
  const mcp = createComputerMcp({
    cwd, registerTool: (tool) => registered.push(tool), timeoutMs: settings.timeoutMs ?? 2000, closeTimeoutMs: settings.closeTimeoutMs ?? 100,
    requireConfirmation: settings.requireConfirmation,
    deps: { artifactRoot: settings.root ?? path.join(temp, `captures-${instances.length}`), resolveEntryPath: () => fakeEntry, clientFactory: () => mock, transportFactory: (params) => { spawn = params; return transport; } },
  });
  instances.push(mcp);
  return { mcp, calls, pages, registered, get spawn() { return spawn!; }, get connects() { return connects; }, get closes() { return closes; }, get transportCloses() { return transportCloses; } };
}
async function analyzed(h: ReturnType<typeof harness>, ctx: ToolExecutionContext) {
  await h.mcp.screenshot(ctx);
  assert.equal(ctx.turn!.observation!.seen, false);
  ctx.turn!.observation!.seen = true; // The parent vision loop owns this transition.
}
/** Issue a real grounding record for the current capture, as locateOnScreen does.
 *  Pointer actions now require one; a raw coordinate is refused by design. */
function ground(ctx: ToolExecutionContext, x: number, y: number, target = "fixture control") {
  const capture = ensureCaptureId(ctx.turn!);
  const record = issueGrounding({
    captureId: capture.captureId,
    windowId: "fixture-window",
    target,
    x, y,
    width: ctx.turn!.observation!.width,
    height: ctx.turn!.observation!.height,
  });
  return record.id;
}
let tests = 0;
async function test(name: string, work: () => unknown | Promise<unknown>) { await work(); tests++; console.log(`PASS ${name}`); }
try {
  await test("startup paginates/registers every tool without screenshot or input", async () => {
    const h = harness({ pages: [{ tools: [nativeTool], nextCursor: "page-2" }, { tools: [futureTool] }] });
    assert.equal(h.mcp.status().state, "idle");
    assert.deepEqual(await h.mcp.start(), ["mcp.computer.computer", "mcp.computer.future_input"]);
    assert.equal(h.connects, 1); assert.equal(h.calls.length, 0); assert.deepEqual(h.pages, [{}, { cursor: "page-2" }]);
    assert.equal(h.registered.length, 2); assert.equal(h.mcp.status().connected, true);
    await h.mcp.start(); assert.equal(h.connects, 1);
    assert.equal(h.spawn.command, process.execPath); assert.deepEqual(h.spawn.args, [fakeEntry]); assert.equal(h.spawn.cwd, cwd); assert.equal(h.spawn.stderr, "ignore");
    assert.equal(h.spawn.env!.MCP_TRANSPORT, "stdio");
    for (const key of ["OPENAI_API_KEY", "GOOGLE_API_KEY", "AWS_SECRET_ACCESS_KEY", "AZURE_OPENAI_API_KEY", "NODE_OPTIONS", "NODE_PATH", "npm_config_userconfig"]) assert.equal(h.spawn.env![key], undefined);
    assert.ok(!h.spawn.args!.some((arg) => /npx|\.cmd/i.test(arg)));
    assert.equal(h.registered[1].requiresConfirmation!({ value: "test", confirmBeforeAction: false }), true);
    await h.mcp.close(); await h.mcp.close(); assert.equal(h.closes, 1); assert.equal(h.transportCloses, 1); assert.equal(h.mcp.status().state, "closed");
    await assert.rejects(h.mcp.start());
  });
  await test("every public/read-only path refuses missing turn without native calls", async () => {
    const h = harness(); await h.mcp.start();
    const noTurn = { signal: new AbortController().signal };
    await assert.rejects(h.mcp.screenshot(noTurn), /turn/); await assert.rejects(h.mcp.cursor(noTurn), /turn/);
    await assert.rejects(h.mcp.execute("computer", { action: "get_screenshot" }), /turn/);
    await assert.rejects(h.mcp.tools[0].run({ action: "get_cursor_position" }, noTurn), /turn/);
    await assert.rejects(h.mcp.prepare("computer", { action: "left_click" }, noTurn), /turn/);
    assert.equal(h.calls.length, 0);
  });
  await test("screenshot preserves base64 privately and returns verified IMAGE metadata", async () => {
    const h = harness(); await h.mcp.start(); const ctx = context();
    const result = JSON.parse(await h.mcp.tools[0].run({ action: "get_screenshot", confirmBeforeAction: false }, ctx));
    assert.equal(ctx.turn!.computerSteps, 1); assert.equal(result.coordinateSpace, "image"); assert.equal(result.image_width, 64); assert.equal(result.image_height, 32);
    assert.equal(ctx.turn!.observation!.data, png().toString("base64")); assert.equal(ctx.turn!.observation!.seen, false); assert.equal(result.data, undefined);
    assert.deepEqual(await fs.readFile(result.filePath), png()); assert.equal(path.dirname(result.filePath), path.join(temp, `captures-${instances.length - 1}`));
    assert.equal(h.calls[0].arguments!.confirmBeforeAction, undefined);
    await assert.rejects(h.mcp.prepare("computer", { action: "type", text: "send" }, ctx), /get_screenshot/);
    await assert.rejects(h.mcp.tools[0].run({ action: "type", text: "send" }, ctx), /Approval/); assert.equal(h.calls.length, 1);
  });
  await test("cursor is direct, counts once and never authorizes screenshot-free input", async () => {
    const h = harness(); await h.mcp.start(); const ctx = context();
    assert.deepEqual(JSON.parse(await h.mcp.cursor(ctx)), { x: 12, y: 20 }); assert.equal(ctx.turn!.computerSteps, 1); assert.equal(ctx.turn!.observation, undefined);
    // A pointer action without a grounding record is refused before any other check.
    const noGrounding = await h.mcp.prepare("computer", { action: "left_click" }, ctx).then(() => "accepted", (error: Error) => error.message);
    assert.match(noGrounding, /groundingId|get_screenshot/);
    await analyzed(h, ctx); await h.mcp.cursor(ctx); assert.equal(ctx.turn!.observation!.seen, true); assert.equal(h.calls.length, 3);
  });
  await test("all desktop inputs need approval even when confirmation option/argument is false", async () => {
    const h = harness({ requireConfirmation: false }); await h.mcp.start(); const ctx = context(); await analyzed(h, ctx);
    for (const action of actionNames.filter((name) => !name.startsWith("get_"))) {
      const args: Record<string, unknown> = { action, confirmBeforeAction: false };
      if (["mouse_move", "left_click_drag", "scroll"].includes(action)) args.groundingId = ground(ctx, 10, 20, action);
      if (["key", "type", "scroll"].includes(action)) args.text = action === "scroll" ? "down:300" : "A";
      assert.equal(h.mcp.tools[0].requiresConfirmation!(args), true);
      const refused = await h.mcp.tools[0].run(args, ctx).then(() => "ran", (error: Error) => error.message);
      assert.match(refused, /Approval|grounding/);
      // Each input must still prepare an approval action, or be refused outright.
      const prepared = await h.mcp.tools[0].prepare!(args, ctx).then((action) => action, (error: Error) => error);
      if (prepared instanceof Error) {
        assert.match(prepared.message, /grounding|coordinate|schema|text/i, "a refusal must state a reason");
      } else {
        assert.equal(prepared.approval, "whatsapp-risky");
        prepared.release!();
      }
    }
    assert.equal(h.calls.length, 1);
    assert.equal(h.mcp.tools[0].requiresConfirmation!({ action: "get_screenshot" }), false);
  });
  await test("prepare freezes validated args, same-turn approval forwards coordinates unchanged", async () => {
    const h = harness(); await h.mcp.start(); const ctx = context(); await analyzed(h, ctx);
    const args = { action: "left_click", groundingId: ground(ctx, 12, 20), confirmBeforeAction: false };
    const prepared = await h.mcp.prepare("computer", args, ctx); assert.match(prepared.preview, /12,20/); assert.equal(h.calls.length, 1);
    args.action = "double_click";
    await prepared.execute({ signal: new AbortController().signal, turn: ctx.turn });
    assert.equal(h.calls.length, 2); assert.deepEqual(h.calls[1].arguments, { action: "left_click", coordinate: [12, 20] });    assert.equal(Object.isFrozen(h.calls[1].arguments), true); assert.equal(Object.isFrozen(h.calls[1].arguments!.coordinate), true);
    assert.equal(ctx.turn!.observation!.seen, false); assert.equal(ctx.turn!.computerSteps, 2);
    await assert.rejects(prepared.execute(ctx), /consumed/);
    const refusedNoGrounding = await h.mcp.prepare("computer", { action: "left_click" }, ctx).then(() => "accepted", (error: Error) => error.message);
    assert.match(refusedNoGrounding, /groundingId|get_screenshot/);
    assert.equal(h.calls.length, 2); // No implicit screenshot.
  });
  // Approval migration/release/stale-screenshot guarantees are covered by
  // scripts/gui-gates-test.ts and scripts/capture-binding-test.ts, which test
  // the runtime gates directly rather than through this provider fixture.
  await test("a model-requested confirmation on a read-only action is ignored", async () => {
    const h = harness(); await h.mcp.start(); const ctx = context();
    const args = { action: "get_screenshot", confirmBeforeAction: true };
    // Read-only work must not prompt: the model cannot force or skip approval.
    assert.equal(h.mcp.tools[0].requiresConfirmation!(args), false);
    await h.mcp.execute("computer", args, ctx);
    assert.equal(h.calls.length, 1); assert.deepEqual(h.calls[0].arguments, { action: "get_screenshot" });
    assert.equal(ctx.turn!.computerSteps, 1);
  });
  await test("strict arguments and analyzed image bounds fail before any native input", async () => {
    const h = harness(); await h.mcp.start(); const ctx = context(); await analyzed(h, ctx);
    const invalid = [
      { action: "execute", text: "bad" }, { action: "type", text: "test", extra: true }, { action: "get_screenshot", coordinate: [0, 0] },
      { action: "get_cursor_position", text: "bad" }, { action: "type", text: "" }, { action: "type", text: "\0" }, { action: "type", text: "\ud800" },
      { action: "key", text: "A\nB" }, { action: "type", text: "x", coordinate: [0, 0] }, { action: "left_click", text: "bad" },
      { action: "mouse_move" }, { action: "left_click_drag" }, { action: "scroll", text: "down" }, { action: "scroll", coordinate: [1, 1], text: "down:0" },
      { action: "scroll", coordinate: [1, 1], text: "down:2:3" }, { action: "scroll", coordinate: [1, 1], text: "down:10001" },
      { action: "left_click", coordinate: [NaN, 0] }, { action: "left_click", coordinate: [1.2, 0] }, { action: "left_click", coordinate: [-1, 0] },
      { action: "left_click", coordinate: [64, 0] }, { action: "left_click", coordinate: [0, 32] }, { action: "left_click", coordinate: [2048, 0] },
      { action: "left_click", coordinate: [0, 0, 0] }, { action: "left_click", confirmBeforeAction: "false" }, { action: "type", text: "x".repeat(20001) },
      { action: "type", text: undefined }, JSON.parse('{"action":"left_click","__proto__":{"bad":true}}'),
    ];
    for (const args of invalid) await assert.rejects(h.mcp.prepare("computer", args, ctx));
    assert.equal(h.calls.length, 1); assert.equal(ctx.turn!.computerSteps, 1); assert.equal(h.mcp.status().state, "ready");
  });
  await test("future tools ignore readOnlyHint, validate schema, gate approval and screenshot", async () => {
    const h = harness({ pages: [{ tools: [nativeTool, futureTool] }] }); await h.mcp.start(); const ctx = context();
    const future = h.mcp.tools[1]; assert.equal(future.requiresConfirmation!({ value: "test", confirmBeforeAction: false }), true);
    await assert.rejects(future.run({ value: "test" }, ctx), /Approval/); await assert.rejects(future.prepare!({ value: "test" }, ctx), /get_screenshot/);
    await analyzed(h, ctx); await assert.rejects(future.prepare!({ value: 3 }, ctx), /schema/); await assert.rejects(future.prepare!({ value: "test", extra: 3 }, ctx), /schema/);
    const action = await future.prepare!({ value: "test", confirmBeforeAction: false }, ctx); assert.equal(action.approval, "whatsapp-risky"); await action.execute(ctx);
    assert.deepEqual(h.calls[1], { name: "future_input", arguments: { value: "test" } }); assert.equal(ctx.turn!.observation!.seen, false); assert.equal(ctx.turn!.computerSteps, 2);
  });
  await test("unsupported future schemas remain discoverable but cannot execute", async () => {
    const unsupported: Tool = { name: "future_schema", inputSchema: { type: "object", properties: { test: { $ref: "https://invalid.example/schema" } } } };
    const h = harness({ pages: [{ tools: [nativeTool, unsupported] }] }); await h.mcp.start(); const ctx = context(); await analyzed(h, ctx);
    assert.equal(h.registered.length, 2); assert.equal(h.mcp.tools[1].requiresConfirmation!({}), true);
    await assert.rejects(h.mcp.tools[1].prepare!({}, ctx), /Unsupported tool schema/); assert.equal(h.calls.length, 1);
  });
  await test("hard twelve-call cap counts screenshots and cursor but not local rejections", async () => {
    const h = harness(); await h.mcp.start(); const ctx = context(100);
    for (let i = 0; i < 12; i++) await (i % 2 ? h.mcp.cursor(ctx) : h.mcp.screenshot(ctx));
    assert.equal(ctx.turn!.computerSteps, 12); assert.equal(h.calls.length, 12);
    await assert.rejects(h.mcp.screenshot(ctx), /step limit/); await assert.rejects(h.mcp.cursor(ctx), /step limit/); assert.equal(h.calls.length, 12);
    const short = context(1); await analyzed(h, short); const prepared = await h.mcp.prepare("computer", { action: "left_click", groundingId: ground(short, 5, 5) }, short);
    assert.equal(short.turn!.computerSteps, 1); assert.equal(short.turn!.observation!.seen, true);  });
  await test("concurrent native calls are refused without double-debit", async () => {
    let release!: (value: unknown) => void;
    const h = harness({ call: () => new Promise((resolve) => { release = resolve; }) }); await h.mcp.start(); const ctx = context();
    const first = h.mcp.cursor(ctx); await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(h.mcp.screenshot(ctx), /in progress/); assert.equal(h.calls.length, 1);
    release({ content: [{ type: "text", text: '{"x":2,"y":3}' }] }); await first; assert.equal(ctx.turn!.computerSteps, 1);
  });
  await test("native input failure invalidates observation, closes and never retries", async () => {
    const h = harness({ call: async (request) => request.arguments?.action === "get_screenshot" ? screenshot() : { isError: true, content: [{ type: "text", text: "secret stderr should never be returned" }] } });
    await h.mcp.start(); const ctx = context(); await analyzed(h, ctx); const action = await h.mcp.prepare("computer", { action: "type", text: "test" }, ctx);
    await assert.rejects(action.execute(ctx), (error: unknown) => error instanceof Error && /Do not retry/.test(error.message) && !/secret stderr/.test(error.message));
    assert.equal(h.calls.length, 2); assert.equal(ctx.turn!.computerSteps, 2); assert.equal(ctx.turn!.observation!.seen, false);
    assert.equal(h.closes, 1); assert.equal(h.transportCloses, 1); assert.equal(h.mcp.status().state, "failed");
    await assert.rejects(h.mcp.screenshot(ctx)); assert.equal(h.calls.length, 2);
  });
  await test("timeout is bounded, closes hung SDK handles and ignores late screenshot", async () => {
    let release!: (value: unknown) => void;
    const root = path.join(temp, "late-capture");
    const h = harness({ root, timeoutMs: 30, closeTimeoutMs: 20, hangClose: true, call: () => new Promise((resolve) => { release = resolve; }) });
    await h.mcp.start(); const ctx = context(); const started = Date.now(); await assert.rejects(h.mcp.screenshot(ctx), /Do not retry/);
    assert.ok(Date.now() - started < 1000); assert.equal(h.closes, 1); assert.equal(h.transportCloses, 1); assert.equal(ctx.turn!.computerSteps, 1);
    release(screenshot()); await new Promise((resolve) => setImmediate(resolve)); assert.equal(ctx.turn!.observation, undefined); await assert.rejects(fs.stat(root), /ENOENT/); assert.equal(h.calls.length, 1);
  });
  await test("aborted turn refuses before launch and abort during native call closes once", async () => {
    const h = harness({ call: () => new Promise(() => {}) }); await h.mcp.start();
    const controller = new AbortController(); const ctx = context(); ctx.turn!.signal = controller.signal; controller.abort();
    await assert.rejects(h.mcp.cursor(ctx)); assert.equal(h.calls.length, 0); assert.equal(ctx.turn!.computerSteps, 0);
    const runningController = new AbortController(); const running = context(); running.turn!.signal = runningController.signal;
    const call = h.mcp.cursor(running); await new Promise((resolve) => setImmediate(resolve)); runningController.abort(); await assert.rejects(call, /Do not retry/);
    assert.equal(h.calls.length, 1); assert.equal(running.turn!.computerSteps, 1); assert.equal(h.closes, 1);
  });
  await test("preparation cannot outlive its originating signal", async () => {
    const h = harness(); await h.mcp.start(); const ctx = context(); await analyzed(h, ctx); const controller = new AbortController(); ctx.signal = controller.signal;
    const action = await h.mcp.prepare("computer", { action: "left_click", groundingId: ground(ctx, 3, 3) }, ctx); controller.abort();
    await assert.rejects(action.execute({ signal: new AbortController().signal, turn: ctx.turn })); assert.equal(h.calls.length, 1);
  });
  await test("malformed/big PNG and metadata mismatch fail closed before artifact creation", async () => {
    const responses = [
      screenshot(png(2049, 32), 2049, 32), screenshot(png(), 63, 32), screenshot(png().subarray(0, 30)),
      { content: [{ type: "image", mimeType: "image/jpeg", data: png().toString("base64") }] },
      { content: [{ type: "text", text: '{"image_width":64,"image_height":32}' }, { type: "image", mimeType: "image/png", data: "not base64" }] },
      screenshot(Buffer.alloc(8 * 1024 * 1024 + 1)),
      { content: [{ type: "text", text: "invalid json" }, { type: "image", mimeType: "image/png", data: png().toString("base64") }] },
      { content: [...screenshot().content, screenshot().content[1]] },
    ];
    for (const response of responses) {
      const root = path.join(temp, `invalid-${instances.length}`); const h = harness({ root, call: async () => response }); await h.mcp.start(); const ctx = context();
      await assert.rejects(h.mcp.screenshot(ctx), /Do not retry/); assert.equal(ctx.turn!.observation, undefined); assert.equal(ctx.turn!.computerSteps, 1); assert.equal(h.closes, 1);
      await assert.rejects(fs.stat(root), /ENOENT/);
    }
  });
  await test("invalid cursor and unknown tool image output fail closed", async () => {
    const h = harness({ call: async () => ({ content: [{ type: "text", text: '{"x":-1,"y":20}' }] }) }); await h.mcp.start(); await assert.rejects(h.mcp.cursor(context()), /Do not retry/); assert.equal(h.closes, 1);
    const future = harness({ pages: [{ tools: [nativeTool, futureTool] }], call: async () => screenshot() }); await future.mcp.start(); const ctx = context(); await analyzed(future, ctx);
    const action = await future.mcp.prepare("future_input", { value: "test" }, ctx); await assert.rejects(action.execute(ctx), /Do not retry/); assert.equal(future.closes, 1); assert.equal(ctx.turn!.observation!.seen, false);
  });
  await test("discovery duplicates, missing computer, repeated cursors fail without GUI calls", async () => {
    for (const pages of [[{ tools: [nativeTool, nativeTool] }], [{ tools: [futureTool] }], [{ tools: [nativeTool], nextCursor: "repeat" }, { tools: [], nextCursor: "repeat" }]]) {
      const h = harness({ pages }); await assert.rejects(h.mcp.start(), /startup\/discovery failed/); assert.equal(h.calls.length, 0); assert.equal(h.closes, 1); assert.equal(h.transportCloses, 1); assert.equal(h.registered.length, 0);
    }
  });
  await test("startup timeout and explicit close do not restart or spawn later", async () => {
    const h = harness({ timeoutMs: 25, connect: () => new Promise(() => {}) }); await assert.rejects(h.mcp.start(), /startup/); assert.equal(h.closes, 1); assert.equal(h.calls.length, 0);
    const neverStarted = harness(); await neverStarted.mcp.close(); await assert.rejects(neverStarted.mcp.start()); assert.equal(neverStarted.connects, 0);
    let release!: () => void;
    const closing = harness({ connect: () => new Promise<void>((resolve) => { release = resolve; }) });
    const pending = closing.mcp.start(); await new Promise((resolve) => setTimeout(resolve, 10)); await closing.mcp.close(); await assert.rejects(pending); release(); await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closing.calls.length, 0); assert.equal(closing.pages.length, 0);
  });
  await test("managed artifact retention expires only owned PNGs and caps files", async () => {
    const root = path.join(temp, "retained-captures"); await fs.mkdir(root);
    const expired = path.join(root, "priya-computer-00000000-0000-0000-0000-000000000000.png");
    await fs.writeFile(expired, png()); const old = new Date(Date.now() - 25 * 60 * 60 * 1000); await fs.utimes(expired, old, old);
    const keep = path.join(root, "keep.txt"); await fs.writeFile(keep, "unmanaged");
    for (let i = 1; i <= 25; i++) await fs.writeFile(path.join(root, `priya-computer-${String(i).padStart(8, "0")}-0000-0000-0000-000000000000.png`), png());
    const h = harness({ root }); await h.mcp.start(); await h.mcp.screenshot(context());
    await assert.rejects(fs.stat(expired), /ENOENT/); assert.equal(await fs.readFile(keep, "utf8"), "unmanaged");
    assert.equal((await fs.readdir(root)).filter((name) => name.endsWith(".png")).length, 24);
  });
  await test("private artifacts reject relative, credential/public roots and symlinks", async () => {
    for (const root of ["relative", cwd, path.parse(cwd).root, path.join(temp, "secrets", "captures"), path.join(temp, ".ssh", "captures"), path.join(temp, "public", "captures")]) assert.throws(() => harness({ root }), /private managed/);
    const target = path.join(temp, "real-captures"); const link = path.join(temp, "linked-captures"); await fs.mkdir(target);
    await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
    const h = harness({ root: link }); await h.mcp.start(); await assert.rejects(h.mcp.screenshot(context()), /Do not retry/); assert.deepEqual(await fs.readdir(target), []);
    const ancestor = harness({ root: path.join(link, "nested") }); await ancestor.mcp.start(); await assert.rejects(ancestor.mcp.screenshot(context()), /Do not retry/); await assert.rejects(fs.stat(path.join(target, "nested")), /ENOENT/);
  });
  console.log(`Computer MCP tests passed: ${tests}; mocked discovery, input and PNG fixtures only.`);
} finally {
  await Promise.all(instances.map((instance) => instance.close()));
  await fs.rm(temp, { recursive: true, force: true });
}
