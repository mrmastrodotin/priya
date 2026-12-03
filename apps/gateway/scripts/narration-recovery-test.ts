// Narration is not execution, and failure recovery is bounded.
//
// A model can print "[TOOL: ...]" all it likes; only the runtime actually runs
// anything. And when an action fails, recovery must be limited: a bounded
// re-plan, then an honest stop, never an endless retry loop.
import assert from "node:assert/strict";
import { createTurnRunner } from "../src/agent/turn.js";
import { clearTools, configureTools, registerTool } from "../src/tools/registry.js";
import type { streamChat } from "../src/ollama.js";

configureTools({ timeoutMs: 2000 });
clearTools();

const stats = { loadMs: 0, promptTokens: 0, evalTokens: 1, evalTps: 1, firstTokenMs: 1, totalMs: 1 };
let passed = 0;
function test(name: string, body: () => void | Promise<void>) {
  return Promise.resolve(body()).then(() => { passed++; console.log(`PASS ${name}`); });
}

try {
  await test("model narration without a real tool call changes nothing", async () => {
    let executed = 0;
    registerTool({
      name: "writeOrEditFile", description: "fixture write", argsSchema: "{}",
      run: async () => { executed++; return "Written."; },
    });
    // The model talks about the call, and even formats it as a fenced block, but
    // never ends the reply with a real one-line marker.
    const narration: typeof streamChat = async (_messages, handlers) => {
      handlers.onDelta("I will write the file now.\n```\n[TOOL: writeOrEditFile {\"filePath\": \"x\"}]\n```\nDone, the file is written!");
      return stats;
    };
    const runner = createTurnRunner({ chat: narration, maxSteps: 8 });
    const question = "write the file";
    const result = await runner.start([{ role: "system", content: "sys" }, { role: "user", content: question }], question);
    assert.equal(executed, 0, "a narrated or fenced tool call must never execute");
    // Nothing mutated, so completing with prose is allowed; the key point is
    // that no side effect happened.
    assert.ok(result.reply.length > 0);
  });

  await test("a failing action triggers bounded recovery, not an endless retry", async () => {
    let attempts = 0;
    clearTools();
    registerTool({
      name: "runPowerShell", description: "fixture shell", argsSchema: "{}",
      run: async () => { attempts++; return "ERROR: the command failed"; },
    });
    const alwaysFails: typeof streamChat = async (_messages, handlers) => {
      handlers.onDelta('[TOOL: runPowerShell {"command":"npm run build"}]');
      return stats;
    };
    const runner = createTurnRunner({ chat: alwaysFails, maxSteps: 12, errorTolerance: 1 });
    const question = "fix the build";
    const result = await runner.start([{ role: "system", content: "sys" }, { role: "user", content: question }], question);
    assert.ok(attempts <= 2, `recovery must be bounded (attempted ${attempts} times)`);
    assert.match(result.reply, /ERROR|failed/i, "the real failure is reported");
  });

  await test("success after one failure is allowed to complete", async () => {
    let attempts = 0;
    clearTools();
    registerTool({
      name: "runPowerShell", description: "fixture shell", argsSchema: "{}",
      run: async () => { attempts++; return attempts === 1 ? "ERROR: first attempt failed" : "Exit code: 0"; },
    });
    let turn = 0;
    const recovers: typeof streamChat = async (_messages, handlers) => {
      turn++;
      handlers.onDelta(turn === 1 ? '[TOOL: runPowerShell {"command":"build"}]' : (turn === 2 ? '[TOOL: runPowerShell {"command":"build"}]' : "The build now passes."));
      return stats;
    };
    const runner = createTurnRunner({ chat: recovers, maxSteps: 12, errorTolerance: 1 });
    const question = "fix the build";
    const result = await runner.start([{ role: "system", content: "sys" }, { role: "user", content: question }], question);
    assert.equal(attempts, 2, "one retry after a failure");
    assert.match(result.reply, /passes/, "a recovered task may report success");
  });

  console.log(`PASS narration and recovery: ${passed} suites (fixtures only)`);
} finally {
  clearTools();
}
