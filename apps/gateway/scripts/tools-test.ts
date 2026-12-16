import assert from "node:assert/strict";
import { clearTools, configureTools, parseToolCall, prepareTool, registerTool, registeredTools, runTool, stopTools } from "../src/tools/registry.js";
import { registerToolModules } from "../src/tools/index.js";
import { ActionConfirmations } from "../src/confirmations.js";
import { createSelfApprovals } from "../src/tools/approvals.js";

clearTools(); configureTools({ timeoutMs: 25 });
const tool = (name: string, run: () => Promise<string>) => ({ name, description: name, argsSchema: "{}", run });
registerTool(tool("throw", async () => { throw "clean failure"; }));
assert.equal(await runTool("throw", {}), "ERROR: clean failure");
registerTool(tool("sync", () => { throw new Error("sync failure"); }));
assert.equal(await runTool("sync", {}), "ERROR: sync failure");
registerTool({ ...tool("timeout", async () => new Promise(() => {})), timeoutMs: 10 });
assert.match(await runTool("timeout", {}), /ERROR: Tool timed out/);
assert.match(await runTool("absent", {}), /unknown tool/);
registerTool({ ...tool("prepared", async () => "bypass"), prepare: async () => ({ preview: "exact", execute: async () => { throw new Error("execute failure"); } }) });
assert.match(await runTool("prepared", {}), /Approval required/);
const action = await prepareTool("prepared", {});
assert.equal(await action.execute(), "ERROR: execute failure");
assert.match(await action.execute(), /consumed/);
registerTool({ ...tool("badPrepare", async () => ""), prepare: async () => { throw new Error("prepare failure"); } });
assert.equal((await prepareTool("badPrepare", {})).preview, "ERROR: prepare failure");
let released = 0;
registerTool({ ...tool("late", async () => ""), prepare: async () => {
  await new Promise((resolve) => setTimeout(resolve, 45)); return { preview: "late", execute: async () => "", release: () => { released++; } };
} });
assert.match((await prepareTool("late", {})).preview, /ERROR: Tool timed out/);
await new Promise((resolve) => setTimeout(resolve, 55)); assert.equal(released, 1);
assert.equal(parseToolCall('Text\n[TOOL: prepared {}]')?.name, "prepared");
assert.equal(parseToolCall('[TOOL: prepared {"ok": true}')?.name, "prepared", "valid JSON object tolerates missing final bracket");
assert.equal(parseToolCall('```\n[TOOL: prepared {}]'), null);
assert.equal(parseToolCall('[TOOL: prepared []]'), null);
// Local models emit Windows paths with single backslashes inside JSON. Those
// must still parse, while legal escapes keep their meaning.
{
  const windows = parseToolCall('[TOOL: listDirectory {"dirPath": "C:\\Users\\Mastro\\Downloads"}]');
  assert.equal(windows?.args.dirPath, "C:\\Users\\Mastro\\Downloads");
  const nested = parseToolCall('[TOOL: writeOrEditFile {"filePath": "D:\\priya\\a.txt", "content": "line\\nnext"}]');
  assert.equal(nested?.args.filePath, "D:\\priya\\a.txt");
  assert.equal(nested?.args.content, "line\nnext", "a legal \\n escape is not double-escaped");
  assert.equal(parseToolCall('[TOOL: bad {"x": 1]'), null, "genuinely malformed JSON is still refused");
}
clearTools();
let disabledCalled = false;
registerToolModules({ memory: () => [tool("memory", async () => "okay")], computer: () => { disabledCalled = true; return []; } },
  { memory: true, files: false, terminal: false, computer: false, whatsapp: false, gmail: false });
assert.deepEqual(registeredTools(), ["memory"]); assert.equal(disabledCalled, false);
assert.throws(() => registerTool(tool("memory", async () => "")), /Duplicate/);
let writes = 0;
const special = () => ({ preview: "⚠️ Agent wants to modify its own codebase: fixture.ts. Reply YES to allow.", approval: "whatsapp-self" as const, execute: async () => { writes++; return "written"; } });
assert.throws(() => new ActionConfirmations().propose("write", special()), /WhatsApp YES/);
const bridge = { connected: false, sendMessage: async (_: string) => {} };
const self = createSelfApprovals(bridge);
assert.match(await self.propose("write", special()), /ERROR/); assert.equal(writes, 0);
bridge.connected = true;
assert.match(await self.propose("write", special()), /Awaiting/);
assert.match(await self.confirm(0), /ERROR/);
assert.match(await self.propose("write", special()), /Another/);
assert.equal(await self.confirm(Date.now() + 1), "written");
assert.match(await self.confirm(Date.now() + 1), /ERROR/); assert.equal(writes, 1);
await self.propose("write", special()); self.clear(); assert.match(await self.confirm(Date.now() + 1), /ERROR/);
stopTools(); assert.match(await runTool("memory", {}), /shutting down/);
configureTools({ timeoutMs: 60_000 }); clearTools();
console.log("PASS tool registry and approval boundaries (24 assertions)");
