import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const gateway = fileURLToPath(new URL("..", import.meta.url));
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const temp = fs.mkdtempSync(path.resolve(os.tmpdir(), "priya-gateway-runtime-"));
const own = (name) => { const file = path.resolve(temp, name); if (!file.startsWith(temp + path.sep)) throw new Error("Invalid isolated path"); return file; };
const probe = net.createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
const child = spawn(process.execPath, ["--import", pathToFileURL(require.resolve("tsx")).href, entry], {
  cwd: gateway, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  env: { ...process.env, PORT: String(port), PRIYA_DATA_DIR: own("data"), PRIYA_BACKUPS_DIR: own("backups"),
    OLLAMA_HOST: "http://127.0.0.1:1", VOICE_SERVICE_URL: "http://127.0.0.1:1",
    LIVE_ENABLED: "false", VOICE_ENABLED: "false", NIGHTLY_ENABLED: "false", EXTRACT_ENABLED: "false",
    GMAIL_ENABLED: "false", WHATSAPP_ENABLED: "false", WHATSAPP_BRIDGE_ENABLED: "false", MCP_SERVERS: "",
    TERMINAL_ENABLED: "false", COMPUTER_USE_ENABLED: "false", WHATSAPP_MEDIA_DIR: own("media") },
});
let output = ""; child.stdout.on("data", (chunk) => { output += chunk; }); child.stderr.on("data", (chunk) => { output += chunk; });
const exited = new Promise((resolve, reject) => { child.on("exit", (code) => resolve(code)); child.on("error", reject); });
const deadline = setTimeout(() => { child.kill(); }, 40_000);
try {
  let ready = false;
  for (let i = 0; i < 600; i++) {
    if (output.includes("Priya gateway on")) { ready = true; break; }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert(ready, output);
  const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) });
  const health = await response.json(); assert.equal(health.port, port); assert.equal(health.ollama, "down");
  assert(fs.existsSync(own("data/priya.db")));
  const taskResponse = await fetch(`http://127.0.0.1:${port}/api/tasks`, { signal: AbortSignal.timeout(5000) });
  const taskData = await taskResponse.json();
  assert.equal(taskResponse.status, 200); assert(Array.isArray(taskData.tasks) && taskData.tasks.every((item) => Number.isInteger(item.id)));
  const strategyResponse = await fetch(`http://127.0.0.1:${port}/api/strategies`, { signal: AbortSignal.timeout(5000) });
  const strategyData = await strategyResponse.json();
  assert.equal(strategyResponse.status, 200);
  assert(Array.isArray(strategyData.strategies) && strategyData.strategies.length >= 8, "seed strategies registered on startup");
  assert(strategyData.strategies.every((item) => Number.isInteger(item.id) && typeof item.trigger === "string"));
  child.send("shutdown"); assert.equal(await exited, 0, output);
  assert.equal(output.includes("Uncaught exception"), false); assert.equal(output.includes("Unhandled rejection"), false);
  console.log("PASS actual isolated gateway startup, local health, private SQLite and Windows IPC shutdown");
} finally {
  clearTimeout(deadline);
  if (child.exitCode === null) { child.kill(); await exited; }
  fs.rmSync(temp, { recursive: true, force: true });
}
