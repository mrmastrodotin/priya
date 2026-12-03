import assert from "node:assert/strict";
import fs from "node:fs/promises";
import syncFs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transform } from "esbuild";
import { createSystemTools, LAUNCH_APPLICATION_HELPER, POWERSHELL_EXECUTABLE, powerShellNeedsConfirmation, validateApplicationUrl } from "../src/system/terminal.js";
import { clearTools, configureTools, registerTool, runTool, prepareTool, toolNeedsConfirmation } from "../src/tools/registry.js";
import { runSubprocess, SubprocessError, type SubprocessRequest } from "../src/runtime/subprocess.js";

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "priya-powershell-test-"));
const cwd = path.join(temp, "workspace");
await fs.mkdir(cwd);
const project = fileURLToPath(new URL("../../..", import.meta.url));
let tests = 0;
const test = async (name: string, work: () => unknown | Promise<unknown>) => { await work(); tests++; console.log(`PASS ${name}`); };
const configSource = await fs.readFile(fileURLToPath(new URL("../src/config.ts", import.meta.url)), "utf8");

// Evaluate config with a stubbed root .env reader; never read the owner's .env.
async function configFixture(dotenv = "", inherited: Record<string, string> = {}, present: string[] = []) {
  const fixtureUrl = pathToFileURL(path.join(temp, "apps", "gateway", "src", "config.ts")).href;
  const compiled = await transform(configSource, { loader: "ts", format: "cjs", target: "es2023", define: { "import.meta.url": JSON.stringify(fixtureUrl) } });
  const module = { exports: {} as Record<string, any> };
  const fixtureFs = { ...syncFs, readFileSync: (file: string) => { assert.equal(path.resolve(file), path.join(temp, ".env")); return dotenv; }, existsSync: (file: string) => present.includes(path.resolve(file)) };
  vm.runInNewContext(compiled.code, { module, exports: module.exports, process: { env: inherited }, URL,
    require: (specifier: string) => {
      if (specifier === "node:fs") return fixtureFs;
      if (specifier === "node:path") return path;
      if (specifier === "node:url") return { fileURLToPath };
      throw new Error(`Unexpected config dependency ${specifier}`);
    } }, { timeout: 1000 });
  return module.exports;
}
function mockedTools(requireConfirmation = true, allowedRoots: readonly string[] = [cwd], deniedPaths: readonly string[] = []) {
  const requests: SubprocessRequest[] = [];
  const tools = createSystemTools({ cwd, requireConfirmation, allowedRoots, deniedPaths,
    runner: async (request) => { requests.push(request); return { stdout: "mock output", stderr: "", exitCode: 0 }; } });
  return { requests, tools, shell: tools[0], app: tools[1] };
}
try {
  await test("quoted dotenv parser is pure and preserves literal values", async () => {
    const { parseDotEnv } = await configFixture();
    const parsed = parseDotEnv('\ufeff# comment\nA="true" # note\nB=\'D:/path with space\'\nC=a=b#literal\nD=plain # comment\nEMPTY=\nexport ROOTS="D:/one;D:/two"\nBAD="unfinished\nTRAIL="value" junk\n__proto__=safe\n');
    assert.equal(parsed.A, "true"); assert.equal(parsed.B, "D:/path with space"); assert.equal(parsed.C, "a=b#literal"); assert.equal(parsed.D, "plain"); assert.equal(parsed.EMPTY, ""); assert.equal(parsed.ROOTS, "D:/one;D:/two");
    assert.equal(parsed.BAD, undefined); assert.equal(parsed.TRAIL, undefined); assert.equal(parsed.__proto__, "safe");
    assert.equal(parseDotEnv('TEXT="line\\nnext"').TEXT, "line\nnext");
    assert.equal(parseDotEnv("TEXT='line\\nnext'").TEXT, "line\\nnext");
    assert.equal(parseDotEnv('WIN="C:\\Program Files\\App"').WIN, "C:\\Program Files\\App");
    assert.equal(parseDotEnv('Q="literal \\"quote\\""').Q, 'literal "quote"');
  });
  await test("config root is module-derived, inherited values win, OS defaults stay off", async () => {
    const { config, root } = await configFixture('PORT="1234"\nTERMINAL_ENABLED="true"\nCOMPUTER_USE_ENABLED="true"', { PORT: "4321", TERMINAL_ENABLED: "false", COMPUTER_USE_ENABLED: "false" });
    assert.equal(path.resolve(root), temp); assert.equal(config.port, 4321); assert.equal(config.terminalEnabled, false); assert.equal(config.computerUseEnabled, false);
    assert.equal(config.computerUseMaxSteps, 12); assert.equal(config.requireConfirmationForRisky, true); assert.equal(Array.from(config.allowedRootPaths).join(), "*"); assert.equal(config.fileBackupsDir, path.join(temp, "data", "file_backups"));
  });
  await test("computer step bounds, policy roots and fail-closed confirmation config", async () => {
    for (const value of ["0", "-1", "101", "1.5", "NaN", "", "Infinity"]) await assert.rejects(configFixture("", { COMPUTER_USE_MAX_STEPS: value }), /COMPUTER_USE_MAX_STEPS/);
    for (const value of ["1", "100"]) assert.equal((await configFixture("", { COMPUTER_USE_MAX_STEPS: value })).config.computerUseMaxSteps, Number(value));
    const { config } = await configFixture('ALLOWED_ROOT_PATHS="one;two; one"\nREQUIRE_CONFIRMATION_FOR_RISKY="false"\nTERMINAL_ENABLED="true"\nCOMPUTER_USE_ENABLED="true"');
    assert.deepEqual(Array.from(config.allowedRootPaths), [path.join(temp, "one"), path.join(temp, "two")]); assert.equal(config.requireConfirmationForRisky, false); assert.equal(config.terminalEnabled, true); assert.equal(config.computerUseEnabled, true);
    assert.equal((await configFixture('REQUIRE_CONFIRMATION_FOR_RISKY=wrong')).config.requireConfirmationForRisky, true);
    for (const value of ["", "; ;", "**", "\\\\server\\share"]) await assert.rejects(configFixture("", { ALLOWED_ROOT_PATHS: value }), /ALLOWED_ROOT_PATHS/);
  });
  await test("WhatsApp default migrates paths without reading or copying credentials", async () => {
    assert.equal((await configFixture()).config.whatsappAuthDir, path.join(temp, "whatsapp_auth"));
    const oldCreds = path.join(temp, "data", "whatsapp-auth", "creds.json");
    assert.equal((await configFixture("", {}, [oldCreds])).config.whatsappAuthDir, path.dirname(oldCreds));
    assert.equal((await configFixture("", {}, [oldCreds, path.join(temp, "whatsapp_auth")])).config.whatsappAuthDir, path.dirname(oldCreds));
    assert.equal((await configFixture("", {}, [oldCreds, path.join(temp, "whatsapp_auth", "creds.json")])).config.whatsappAuthDir, path.join(temp, "whatsapp_auth"));
    assert.equal((await configFixture("", { WHATSAPP_AUTH_DIR: "explicit-login" }, [oldCreds])).config.whatsappAuthDir, path.join(temp, "explicit-login"));
  });
  await test("readonly whitelist admits only exact bare Get-Date and Get-Location", () => {
    for (const command of ["Get-Date", "get-date", "GET-LOCATION", "Get-Location"]) assert.equal(powerShellNeedsConfirmation({ command }), false);
    for (const command of ["Get-Content .env", "Get-ChildItem", " Get-Date", "Get-Date ", "Get-Date\n", "Get-Date; Remove-Item x", "Get-Date | Out-File x", "Get-Date > x", "Get-Date -Format o", "Get-Location && cmd /c del x", "Get-D`ate", "& 'Get-Date'", "gci", "gc", "[char]71", "$x='Get-Date';&$x", "Get-Date # comment", "Get-Date\u202e", "Get-Date\0"]) assert.equal(powerShellNeedsConfirmation({ command }), true, command);
    assert.equal(powerShellNeedsConfirmation({}), true);
  });
  await test("application URL policy rejects credentials, local addresses and invalid schemes without fetching", () => {
    for (const target of ["https://example.com/path?q=one", "HTTP://example.com:8080/path", "https://8.8.8.8/", "https://[2606:4700:4700::1111]/"]) assert.ok(validateApplicationUrl(target));
    for (const target of ["file:///C:/x", "javascript:alert(1)", "https://user:pass@example.com/", "http://localhost/", "http://localhost./", "http://a.localhost/", "http://127.0.0.1/", "http://2130706433/", "http://0x7f000001/", "http://10.0.0.1/", "http://192.168.1.2/", "http://169.254.169.254/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[fd00::1]/", "http://printer/", "http://printer.local/", "http://bad\\host/", " https://example.com/", "https://example.com/\n"]) assert.throws(() => validateApplicationUrl(target), Error, target);
  });
  await test("direct risky calls refuse without spawning and validate argument shapes", async () => {
    const mock = mockedTools();
    assert.match(await mock.shell.run({ command: "Remove-Item x" }), /Approval required/); assert.match(await mock.app.run({ appOrUrl: "notepad" }), /Approval required/); assert.equal(mock.requests.length, 0);
    for (const args of [{ command: "" }, { command: 1 }, { command: "x\0" }, { command: "x", shell: true }, { command: "x", timeoutMs: 0 }, { command: "x", workingDir: cwd, cwd }]) await assert.rejects(mock.shell.run(args));
    for (const args of [{ appOrUrl: "javascript:bad" }, { appOrUrl: "file:///bad" }, { appOrUrl: "cmd /c del" }, { appOrUrl: "x.cmd" }, { appOrUrl: "https://example.com/", args: ["extra"] }, { appOrUrl: "notepad", args: ["x\0"] }, { appOrUrl: "notepad", target: "calc" }, { appOrUrl: "notepad", timeoutMs: 120001 }]) await assert.rejects(mock.app.run(args));
    assert.equal(mock.requests.length, 0);
  });
  if (process.platform === "win32") {
    await test("mock PowerShell preparation is inert, original command is frozen, execution gets signal", async () => {
      const mock = mockedTools(); const command = 'Get-Content "D:/literal path"; Write-Output \'$value & $(data)\'';
      const args: Record<string, unknown> = { command, workingDir: cwd, timeoutMs: 31000 };
      const prepared = await mock.shell.prepare!(args); assert.equal(mock.requests.length, 0); assert.equal(prepared.approval, "whatsapp-risky"); assert.match(prepared.preview, /Exact original arguments/); assert.match(prepared.preview, /NOT filesystem-sandboxed/);
      const preview = prepared.preview; args.command = "Remove-Item changed"; args.workingDir = temp; args.timeoutMs = 1;
      const signal = new AbortController().signal; await prepared.execute({ signal });
      assert.equal(prepared.preview, preview); assert.equal(mock.requests.length, 1); assert.equal(mock.requests[0].executable.toLowerCase(), POWERSHELL_EXECUTABLE.toLowerCase()); assert.deepEqual(mock.requests[0].args, ["-NoProfile", "-NonInteractive", "-Command", command]); assert.equal(mock.requests[0].timeoutMs, 31000); assert.equal(mock.requests[0].signal, signal); assert.equal(mock.requests[0].cwd, cwd); assert.equal(mock.requests[0].stdin, undefined);
      assert.equal(mock.requests[0].env?.WHATSAPP_APIKEY, undefined); assert.equal(mock.requests[0].env?.PSModulePath, undefined);
      await assert.rejects(prepared.execute(), /consumed/); assert.equal(mock.requests.length, 1);
      const cancelled = await mock.shell.prepare!({ command: "Remove-Item x" }); cancelled.release!(); await assert.rejects(cancelled.execute(), /consumed/);
    });
    await test("safe commands auto-run but working directories remain root and credential constrained", async () => {
      const mock = mockedTools(); await mock.shell.run({ command: "Get-Date" }); await mock.shell.run({ command: "Get-Location", cwd }); assert.equal(mock.requests.length, 2); assert.equal(mock.requests[0].timeoutMs, 30000);
      await assert.rejects(mock.shell.run({ command: "Get-Date", workingDir: temp }), /outside/);
      await assert.rejects(mock.shell.run({ command: "Get-Date", workingDir: "relative" }), /absolute/);
      const protectedDir = path.join(cwd, "private-login"); await fs.mkdir(protectedDir);
      await assert.rejects(mockedTools(true, [cwd], [protectedDir]).shell.run({ command: "Get-Date", workingDir: protectedDir }), /credential/);
      const secretDir = path.join(cwd, "credentials"); await fs.mkdir(secretDir);
      await assert.rejects(mock.shell.run({ command: "Get-Location", workingDir: secretDir }), /Secret|credential/);
      const link = path.join(cwd, "outside-link"); await fs.symlink(temp, link, "junction");
      await assert.rejects(mock.shell.run({ command: "Get-Date", workingDir: link }), /link|junction|alias/i);
    });
    await test("application helper receives original URL/arguments as JSON only, approval is one-shot", async () => {
      const mock = mockedTools(); const raw = "https://example.com/path?q=%24%28literal%29&x=%3B";
      const args: Record<string, unknown> = { appOrUrl: raw };
      const prepared = await mock.app.prepare!(args); assert.equal(mock.requests.length, 0); assert.equal(prepared.approval, "whatsapp-risky"); args.appOrUrl = "https://changed.example/"; await prepared.execute();
      assert.deepEqual(mock.requests[0].args, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", LAUNCH_APPLICATION_HELPER]); assert.equal(JSON.parse(mock.requests[0].stdin!).target, raw); assert.ok(!mock.requests[0].args.includes(raw));
      const appArgs: Record<string, unknown> = { appOrUrl: "notepad", args: ["literal space", '$x; & "quote"', ""] };
      const next = await mock.app.prepare!(appArgs); (appArgs.args as string[])[0] = "changed"; await next.execute(); assert.deepEqual(JSON.parse(mock.requests[1].stdin!).args, ["literal space", '$x; & "quote"', ""]);
      await assert.rejects(next.execute(), /consumed/);
      const target = path.join(cwd, "fixture.exe"); await fs.writeFile(target, "not actually executed");
      const local = await mock.app.prepare!({ appOrUrl: target }); await fs.appendFile(target, "changed"); await assert.rejects(local.execute(), /changed after preview/); assert.equal(mock.requests.length, 2);
      await assert.rejects(mock.app.prepare!({ appOrUrl: process.execPath }), /outside/);
    });
    await test("abort and disabled confirmation behavior do not lose guardrails", async () => {
      const mock = mockedTools(false); assert.equal(mock.shell.requiresConfirmation!({ command: "Remove-Item x" }), false); assert.equal(mock.app.requiresConfirmation!({ appOrUrl: "notepad" }), false);
      const prepared = await mock.shell.prepare!({ command: "Write-Output literal" }); assert.equal(prepared.approval, undefined);
      const controller = new AbortController(); controller.abort(); await assert.rejects(prepared.execute({ signal: controller.signal })); assert.equal(mock.requests.length, 0);
      await mock.shell.run({ command: "Write-Output literal" }); await mock.app.run({ appOrUrl: "notepad" }); assert.equal(mock.requests.length, 2);
      await assert.rejects(mock.app.run({ appOrUrl: "http://127.0.0.1/" }));
      await assert.rejects(mock.shell.run({ command: "Get-Date", workingDir: temp }), /outside/);
    });
    await test("registry allows nonrisky direct calls, refuses risky ones, forwards parent cancellation", async () => {
      clearTools(); configureTools({ timeoutMs: 60000 }); const mock = mockedTools(); mock.tools.forEach(registerTool);
      assert.equal(toolNeedsConfirmation("runPowerShell", { command: "Get-Date" }), false); assert.equal(toolNeedsConfirmation("runPowerShell", { command: "Get-Content x" }), true); assert.equal(toolNeedsConfirmation("openApplication", { appOrUrl: "notepad" }), true);
      assert.match(await runTool("runPowerShell", { command: "Get-Content x" }), /Approval required/); assert.equal(mock.requests.length, 0);
      assert.match(await runTool("runPowerShell", { command: "Get-Date" }), /mock output/); assert.equal(mock.requests.length, 1); assert.ok(mock.requests[0].signal instanceof AbortSignal);
      const approval = await prepareTool("openApplication", { appOrUrl: "notepad" }); assert.equal(approval.approval, "whatsapp-risky"); await approval.execute(); assert.equal(mock.requests.length, 2); assert.ok(mock.requests[1].signal instanceof AbortSignal);
      clearTools();
    });
    await test("bounded runner errors preserve output without automatic retries", async () => {
      let calls = 0; const [tool] = createSystemTools({ cwd, allowedRoots: [cwd], deniedPaths: [], requireConfirmation: false, runner: async () => { calls++; throw new SubprocessError("timeout", "owned process stopped; partial effects possible", "partial", "warning"); } });
      const result = await tool.run({ command: "Get-Date" }); assert.match(result, /partial effects/); assert.match(result, /partial/); assert.equal(calls, 1);
    });
    await test("Start-Process is intercepted in helper fixture; native argument boundaries stay literal", async () => {
      const fixture = path.join(temp, "intercept-launch.ps1");
      await fs.writeFile(fixture, 'param([string]$Helper)\nfunction Start-Process {\n [CmdletBinding()] param([string]$FilePath,[string[]]$ArgumentList,[string]$WorkingDirectory)\n [Console]::Out.WriteLine((@{filePath=$FilePath;argumentList=$ArgumentList;cwd=$WorkingDirectory} | ConvertTo-Json -Compress))\n}\n. $Helper\n');
      const argv = ["literal space", '$x; & "quote"', "C:\\folder\\", "", "plain", 'slashes\\\\"quote'];
      const response = await runSubprocess({ executable: POWERSHELL_EXECUTABLE, args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", fixture, "-Helper", LAUNCH_APPLICATION_HELPER], cwd,
        stdin: JSON.stringify({ target: process.execPath, kind: "path", args: argv, allowedRoots: ["*"], deniedPaths: [], cwd }), timeoutMs: 30000 });
      const lines = response.stdout.trim().split(/\r?\n/); const intercepted = JSON.parse(lines[0]);
      assert.equal(intercepted.filePath.toLowerCase(), process.execPath.toLowerCase()); assert.equal(intercepted.cwd, cwd);
      const quote = (arg: string) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
      assert.equal(intercepted.argumentList[0], argv.map(quote).join(" ")); assert.equal(JSON.parse(lines[1]).started, true);
    });
    await test("fixed helper parses; rejected requests never launch a real application", async () => {
      const parseOnly = '$file=[Console]::In.ReadToEnd();$errors=$null;$tokens=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($file,[ref]$tokens,[ref]$errors);if($errors.Count){$errors|ForEach-Object{[Console]::Error.WriteLine($_.Message)};exit 1};[Console]::Out.WriteLine("parsed")';
      const parser = await runSubprocess({ executable: POWERSHELL_EXECUTABLE, args: ["-NoProfile", "-NonInteractive", "-Command", parseOnly], stdin: LAUNCH_APPLICATION_HELPER, cwd, timeoutMs: 30000 }); assert.match(parser.stdout, /parsed/);
      for (const kind of ["bad", "url"]) {
        const invalid = JSON.stringify({ target: "http://127.0.0.1/", kind, args: [], allowedRoots: ["*"], deniedPaths: [], cwd });
        await assert.rejects(runSubprocess({ executable: POWERSHELL_EXECUTABLE, args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", LAUNCH_APPLICATION_HELPER], cwd, stdin: invalid, timeoutMs: 30000 }), (error: unknown) => error instanceof SubprocessError && error.kind === "exit");
      }
    });
  } else {
    console.log("SKIP Windows runtime tests on this platform; validation and config tests are portable.");
  }
  await test("helper has no dynamic code evaluation or web fetch; example and ignore rules are consistent", async () => {
    const helper = await fs.readFile(LAUNCH_APPLICATION_HELPER, "utf8"); assert.doesNotMatch(helper, /Invoke-Expression|Invoke-WebRequest|DownloadString|Get-Command|\bResolve-DnsName\b/i); assert.match(helper, /Start-Process/); assert.match(helper, /ConvertFrom-Json/); assert.match(helper, /Quote-NativeArgument/);
    const example = await fs.readFile(path.join(project, ".env.example"), "utf8"); const { parseDotEnv } = await configFixture(); const parsed = parseDotEnv(example);
    assert.equal(parsed.TERMINAL_ENABLED, "true"); assert.equal(parsed.COMPUTER_USE_ENABLED, "true"); assert.equal(parsed.REQUIRE_CONFIRMATION_FOR_RISKY, "true"); assert.equal(parsed.ALLOWED_ROOT_PATHS, "*");
    const ignore = (await fs.readFile(path.join(project, ".gitignore"), "utf8")).split(/\r?\n/).filter(Boolean); assert.equal(new Set(ignore).size, ignore.length); assert.ok(ignore.includes(".env")); assert.ok(ignore.includes("data/file_backups/")); assert.ok(ignore.includes("**/creds.json"));
  });
  console.log(`${tests} PowerShell/config tests passed. Actions use mock runners; no real command/file mutations or application opens were executed.`);
} finally { clearTools(); await fs.rm(temp, { recursive: true, force: true }); }
