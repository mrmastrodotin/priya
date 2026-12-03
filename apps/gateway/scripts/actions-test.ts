import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSubprocess, sanitizedEnvironment, SubprocessError, validatedExecutable, type SubprocessRequest } from "../src/runtime/subprocess.js";
import { createTerminalTools, validateTerminalRequest } from "../src/terminal/tools.js";
import { createComputerTools, validateComputerRequest, WINDOWS_COMPUTER_HELPER } from "../src/computer/tools.js";
import { clearTools, registerTool, runTool, prepareTool } from "../src/tools/registry.js";

// Fixture mode runs only this owned child; no real computer actions except helper status.
const mode = process.argv[2];
if (mode === "--fixture") {
  const operation = process.argv[3];
  if (operation === "args") process.stdout.write(JSON.stringify({ args: process.argv.slice(4), cwd: process.cwd(), token: process.env.ACTIONS_TEST_TOKEN ?? null, nodeOptions: process.env.NODE_OPTIONS ?? null, lang: process.env.LANG ?? null }));
  else if (operation === "fail") { process.stderr.write("owned fixture failure"); process.exitCode = 7; }
  else if (operation === "output") { process.stdout.write("x".repeat(200000)); setTimeout(() => {}, 30000); }
  else if (operation === "wait") { process.stdout.write(String(process.pid)); setTimeout(() => {}, 30000); }
  else if (operation === "ansi") process.stdout.write("\u001b[31mred\u001b[0m\u0000");
} else {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const fixture = fileURLToPath(import.meta.url);
  const executable = process.execPath;
  const loader = import.meta.resolve("tsx/esm");
  const fixtureArgs = (operation: string, ...args: string[]) => ["--import", loader, fixture, "--fixture", operation, ...args];
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "priya-actions-test-"));
  const request = (operation: string): SubprocessRequest => ({ executable, args: fixtureArgs(operation), cwd, timeoutMs: 10000, maxOutputBytes: 262144 });
  let tests = 0;
  const test = async (name: string, work: () => unknown | Promise<unknown>) => { await work(); tests++; console.log(`PASS ${name}`); };
  const failedProcess = async (work: Promise<unknown>, kind: SubprocessError["kind"]) => {
    try { await work; assert.fail(`Expected ${kind}`); } catch (error) { assert.ok(error instanceof SubprocessError); assert.equal(error.kind, kind); return error; }
  };
  try {
    await test("environment allowlist excludes secrets and startup injection", () => {
      const env = sanitizedEnvironment({ SystemRoot: "C:\\Windows", LANG: "en_US", ACTIONS_TEST_TOKEN: "hidden", NODE_OPTIONS: "unsafe", PSModulePath: "unsafe", PATH: "trusted" }, ["SystemRoot", "LANG", "ACTIONS_TEST_TOKEN", "NODE_OPTIONS", "PSModulePath", "PATH"]);
      assert.deepEqual(Object.keys(env).sort(), ["LANG", "PATH", "SystemRoot"]);
      assert.throws(() => sanitizedEnvironment({}, ["bad=name"]));
    });
    await test("owned fixture receives literal arguments without a shell", async () => {
      const literals = ["space value", 'quote"value', "$(no-shell)", "; & | > < %PATH%", "emoji \u{1f642}"];
      const result = await runSubprocess({ ...request("args"), args: fixtureArgs("args", ...literals), env: { ...process.env, ACTIONS_TEST_TOKEN: "hidden", NODE_OPTIONS: "--bad-option", LANG: "fixture-lang" }, envAllowlist: ["SystemRoot", "TEMP", "TMP", "LANG", "ACTIONS_TEST_TOKEN", "NODE_OPTIONS"] });
      const parsed = JSON.parse(result.stdout); assert.deepEqual(parsed.args, literals); assert.equal(parsed.token, null); assert.equal(parsed.nodeOptions, null); assert.equal(parsed.lang, "fixture-lang");
    });
    await test("bounded subprocess reports nonzero exit cleanly", async () => { const error = await failedProcess(runSubprocess(request("fail")), "exit"); assert.equal(error.exitCode, 7); assert.equal(error.stderr, "owned fixture failure"); });
    await test("bounded subprocess strips output terminal controls", async () => { assert.equal((await runSubprocess(request("ansi"))).stdout, "red"); });
    await test("output cap terminates only the owned fixture", async () => { const error = await failedProcess(runSubprocess({ ...request("output"), maxOutputBytes: 1024 }), "output_limit"); assert.ok(Buffer.byteLength(error.stdout) <= 1024); });
    await test("deadline terminates owned fixture", async () => { await failedProcess(runSubprocess({ ...request("wait"), timeoutMs: 500 }), "timeout"); });
    await test("pre-aborted signal starts nothing", async () => { const controller = new AbortController(); controller.abort(); await failedProcess(runSubprocess({ ...request("wait"), signal: controller.signal }), "abort"); });
    await test("abort terminates owned PID without retry", async () => {
      const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 500);
      const error = await failedProcess(runSubprocess({ ...request("wait"), signal: controller.signal }), "abort"); clearTimeout(timer);
      const pid = Number(error.stdout.trim()); if (Number.isInteger(pid) && pid > 0) assert.throws(() => process.kill(pid, 0));
    });
    await test("executable and terminal validators reject unsafe inputs", async () => {
      await assert.rejects(validatedExecutable("node")); await assert.rejects(validatedExecutable(cwd));
      const wrapper = path.join(temp, "npm.cmd"); await fs.writeFile(wrapper, "@exit /b 0");
      if (process.platform === "win32") await assert.rejects(validatedExecutable(wrapper), /wrappers/);
      const deps = { cwd, executable };
      for (const args of [{ args: "one string" }, { args: ["nul\0"] }, { shell: true }, { cwd: "relative" }, { timeoutMs: 0 }, { timeoutMs: 120001 }, { executable: "npm.cmd" }]) await assert.rejects(validateTerminalRequest(args, deps));
      const known = await validateTerminalRequest({ executable: "node", args: [] }, { ...deps, knownExecutables: { node: executable } }); assert.equal(known.executable.toLowerCase(), executable.toLowerCase());
    });
    await test("terminal opt-in, inert prepare, frozen preview, one-shot approval", async () => {
      assert.deepEqual(createTerminalTools({ cwd }), []);
      let launches = 0; let captured: SubprocessRequest | undefined;
      const [tool] = createTerminalTools({ enabled: true, cwd, executable, runner: async (input) => { launches++; captured = input; return { stdout: "ok", stderr: "", exitCode: 0 }; } });
      assert.match(await tool.run({}), /Approval required/);
      const args: Record<string, unknown> = { args: ["--literal", "value"] };
      const action = await tool.prepare!(args); assert.equal(launches, 0); assert.match(action.preview, /broad/); assert.match(action.preview, /--literal/);
      (args.args as string[])[1] = "changed";
      await action.execute(); assert.equal(launches, 1); assert.deepEqual(captured!.args, ["--literal", "value"]);
      await assert.rejects(action.execute(), /consumed/);
      const released = await tool.prepare!({}); released.release!(); await assert.rejects(released.execute(), /consumed/); assert.equal(launches, 1);
    });
    await test("terminal detects executable change after approval", async () => {
      const copy = path.join(temp, process.platform === "win32" ? "fixture.exe" : "fixture"); await fs.copyFile(executable, copy); await fs.chmod(copy, 0o700);
      let calls = 0; const [tool] = createTerminalTools({ enabled: true, cwd, executable: copy, runner: async () => { calls++; return { stdout: "", stderr: "", exitCode: 0 }; } });
      const prepared = await tool.prepare!({}); await fs.appendFile(copy, "changed"); await assert.rejects(prepared.execute(), /changed after preview/); assert.equal(calls, 0);
    });
    await test("inspection and input request caps reject extra data", () => {
      assert.deepEqual(validateComputerRequest("inspect", { maxNodes: 2, maxDepth: 0 }), { action: "inspect", maxNodes: 2, maxDepth: 0 });
      for (const args of [{ maxNodes: 201 }, { maxDepth: 9 }, { maxNodes: "2" }, { script: "bad" }]) assert.throws(() => validateComputerRequest("inspect", args));
      assert.throws(() => validateComputerRequest("screenshot", { artifactPath: "elsewhere.png" })); assert.throws(() => validateComputerRequest("screenshot", { maxWidth: 1921 }));
      assert.throws(() => validateComputerRequest("click", { x: 1.5, y: 2 })); assert.throws(() => validateComputerRequest("click", { x: 1, y: 2, button: "middle" }));
      assert.throws(() => validateComputerRequest("type", { text: "line\ncommand" })); assert.throws(() => validateComputerRequest("type", { text: "\ud800" }));
      assert.throws(() => validateComputerRequest("key", { key: "CTRL+A" })); assert.throws(() => validateComputerRequest("key", { key: "A", modifiers: ["CTRL"] }));
      assert.equal(validateComputerRequest("type", { text: "literal {ENTER} \u{1f642}" }).text, "literal {ENTER} \u{1f642}");
    });
    await test("computer tools all opt-in and prepare-only; no real desktop calls", async () => {
      assert.deepEqual(createComputerTools({ cwd }), []);
      let calls = 0; let captured: SubprocessRequest | undefined;
      const tools = createComputerTools({ enabled: true, cwd, platform: "win32", powershellExecutable: executable, artifactRoot: path.join(temp, "captures"), runner: async (input) => {
        calls++; captured = input; const parsed = JSON.parse(input.stdin!);
        return { stdout: JSON.stringify(parsed.action === "inspect" ? { ok: true, action: parsed.action, nodes: [], truncated: false } : parsed.action === "status" ? { ok: true, action: parsed.action, status: { active: true, unlocked: true } } : { ok: true, action: parsed.action, inputAccepted: true }), stderr: "", exitCode: 0 };
      } });
      const inputs: Record<string, Record<string, unknown>> = { status: {}, screenshot: {}, inspect: { maxNodes: 1, maxDepth: 0 }, click: { x: 10, y: 20 }, type: { text: 'literal "$value"; {ENTER}' }, key: { key: "TAB" } };
      for (const tool of tools) {
        const name = tool.name.replace("computer_", ""); assert.match(await tool.run(inputs[name]), /Approval required/);
        const prepared = await tool.prepare!(inputs[name]); assert.equal(calls, name === "status" ? 0 : name === "screenshot" ? 1 : name === "inspect" ? 1 : name === "click" ? 2 : name === "type" ? 3 : 4);
        assert.match(prepared.preview, /Exact request/);
        if (name === "screenshot") { prepared.release!(); await assert.rejects(prepared.execute(), /consumed/); }
        else { await prepared.execute(); assert.equal(captured!.args.at(-1), WINDOWS_COMPUTER_HELPER); assert.ok(!captured!.args.includes("-Command")); await assert.rejects(prepared.execute(), /consumed/); }
      }
      assert.equal(calls, 5); await assert.rejects(fs.stat(path.join(temp, "captures")), /ENOENT/);
    });
    await test("computer screenshot is mock-only and artifact retention is local", async () => {
      const root = path.join(temp, "managed"); await fs.mkdir(root);
      const old = path.join(root, "priya-computer-00000000-0000-0000-0000-000000000000.png"); await fs.writeFile(old, "old"); await fs.writeFile(path.join(root, "keep.txt"), "unmanaged");
      const tools = createComputerTools({ enabled: true, cwd, platform: "win32", powershellExecutable: executable, artifactRoot: root, retentionMaxFiles: 1, runner: async (input) => {
        const req = JSON.parse(input.stdin!); assert.ok(req.artifactPath.startsWith(root + path.sep));
        // Synthetic PNG header, never a screenshot of the real desktop.
        const png = Buffer.alloc(24); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png); png.write("IHDR", 12); png.writeUInt32BE(64, 16); png.writeUInt32BE(64, 20);
        await fs.writeFile(req.artifactPath, png, { flag: "wx" });
        return { stdout: JSON.stringify({ ok: true, action: "screenshot" }), stderr: "", exitCode: 0 };
      } });
      const prepared = await tools.find((tool) => tool.name === "computer_screenshot")!.prepare!({ maxWidth: 64, maxHeight: 64 });
      assert.match(await prepared.execute(), /Local screenshot saved/); await assert.rejects(fs.stat(old), /ENOENT/); assert.equal(await fs.readFile(path.join(root, "keep.txt"), "utf8"), "unmanaged");
    });
    await test("mock inspection response cannot exceed requested tree", async () => {
      const tools = createComputerTools({ enabled: true, cwd, platform: "win32", powershellExecutable: executable, runner: async () => ({ stdout: JSON.stringify({ ok: true, action: "inspect", nodes: [{ depth: 9 }], truncated: false }), stderr: "", exitCode: 0 }) });
      const prepared = await tools.find((tool) => tool.name === "computer_inspect")!.prepare!({ maxNodes: 1, maxDepth: 0 }); await assert.rejects(prepared.execute(), /outcome is unknown/);
    });
    await test("registry refuses direct run and propagates execution signal", async () => {
      clearTools(); let signal: AbortSignal | undefined;
      const [tool] = createTerminalTools({ enabled: true, cwd, executable, runner: async (input) => { signal = input.signal; return { stdout: "", stderr: "", exitCode: 0 }; } });
      registerTool(tool); assert.match(await runTool("terminal_exec", {}), /Approval required/); const prepared = await prepareTool("terminal_exec", {}); await prepared.execute(); assert.ok(signal instanceof AbortSignal); clearTools();
    });
    await test("fixed helper compiles and performs status only", async () => {
      const source = await fs.readFile(WINDOWS_COMPUTER_HELPER, "utf8");
      assert.doesNotMatch(source, /Invoke-Expression|Set-Clipboard|Get-Clipboard|SendKeys|DownloadString|Invoke-WebRequest/);
      if (process.platform !== "win32") { console.log("SKIP Windows helper status on non-Windows"); return; }
      const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      try {
        const output = await runSubprocess({ executable: powershell, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", WINDOWS_COMPUTER_HELPER], cwd, stdin: '{"action":"status"}', timeoutMs: 30000, maxOutputBytes: 65536 });
        const parsed = JSON.parse(output.stdout); assert.equal(parsed.action, "status"); assert.equal(parsed.ok, true);
      } catch (error) {
        assert.ok(error instanceof SubprocessError); assert.equal(error.kind, "exit");
        assert.match(error.stderr, /Interactive session required|Windows session is not active|Visible window station required|Input desktop unavailable or locked|Active unlocked input desktop required/);
        console.log("PASS helper compiled and failed closed for unavailable interactive desktop");
      }
    });
    console.log(`${tests} action tests passed; no real screenshot, inspection, pointer or keyboard actions performed.`);
  } finally { clearTools(); await fs.rm(temp, { recursive: true, force: true }); }
}
