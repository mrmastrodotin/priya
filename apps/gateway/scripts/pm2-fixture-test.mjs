import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const gateway = fileURLToPath(new URL("..", import.meta.url));
const pm2 = require.resolve("pm2/bin/pm2");
const root = require("../../../ecosystem.config.cjs");
assert.deepEqual(require("../ecosystem.config.cjs"), root);
const app = root.apps[0];
assert.equal(app.name, "personal-agent"); assert.equal(app.autorestart, true);
assert.equal(app.max_restarts, 10); assert.equal(app.restart_delay, 3000);
assert.equal(app.instances, 1); assert.equal(app.shutdown_with_message, true);
assert(fs.existsSync(app.script)); assert(fs.existsSync(fileURLToPath(app.node_args[1])));
assert(path.isAbsolute(app.cwd)); assert.equal(path.basename(path.dirname(app.out_file)), "logs");
const temp = fs.mkdtempSync(path.resolve(os.tmpdir(), "priya-pm2-"));
const own = (name) => { const file = path.resolve(temp, name); if (!file.startsWith(temp + path.sep)) throw new Error("Fixture escaped private directory"); return file; };
const home = own("pm2-home");
const name = `priya-fixture-${process.pid}`;
const env = { ...process.env, PM2_HOME: home, PM2_SILENT: "true" };
const command = async (...args) => (await run(process.execPath, [pm2, ...args], { cwd: gateway, env, timeout: 30000, maxBuffer: 1024 * 1024 })).stdout;
const list = async () => { const text = await command("jlist"); return JSON.parse(text.slice(text.indexOf("["))).find((item) => item.name === name); };
const wait = async (test) => { for (let i = 0; i < 60; i++) { const item = await list(); if (await test(item)) return item; await new Promise((resolve) => setTimeout(resolve, 500)); } throw new Error("PM2 fixture did not reach expected state"); };
try {
  const entry = own("fixture.ts");
  fs.writeFileSync(entry, 'import fs from "node:fs"; const label: string = "fixture ready"; console.log(label, process.pid); process.on("message", message => { if(message === "shutdown") { console.log("fixture shutdown"); process.exit(0); } }); setInterval(() => { if(fs.existsSync("restart.flag")) { fs.unlinkSync("restart.flag"); console.log("fixture intentional exit"); process.exit(0); } }, 100);');
  const ecosystem = own("ecosystem.config.cjs");
  fs.writeFileSync(ecosystem, "module.exports=" + JSON.stringify({ apps: [{ ...app, name, cwd: temp, script: entry,
    min_uptime: "1s", out_file: own("fixture-out.log"), error_file: own("fixture-error.log") }] }));
  await command("start", ecosystem);
  const first = await wait((item) => item?.pm2_env.status === "online");
  await command("restart", name);
  const second = await wait((item) => item?.pm2_env.status === "online" && item.pid !== first.pid);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  // Only the PID returned for our private fixture is terminated to test recovery.
  await run(process.execPath, ["-e", "process.kill(Number(process.argv[1]))", String(second.pid)], { env, timeout: 5000 });
  const recovered = await wait((item) => item?.pm2_env.status === "online" && item.pid !== second.pid);
  fs.writeFileSync(own("restart.flag"), "fixture-only");
  const intentional = await wait((item) => item?.pm2_env.status === "online" && item.pid !== recovered.pid);
  await new Promise((resolve) => setTimeout(resolve, 500));
  await command("stop", name); await wait((item) => item?.pm2_env.status === "stopped");
  const logs = fs.readFileSync(own("fixture-out.log"), "utf8"); assert.match(logs, /fixture ready/); assert.match(logs, /fixture shutdown/);
  console.log(`PASS isolated PM2: start ${first.pid}, restart ${second.pid}, crash recovery ${recovered.pid}, exit-0 respawn ${intentional.pid}, IPC stop and logs`);
} catch (error) {
  for (const entry of fs.readdirSync(temp)) {
    if (/^fixture.*\.log$/.test(entry)) console.error(fs.readFileSync(own(entry), "utf8").slice(-4000));
  }
  throw error;
} finally {
  await command("kill").catch(() => {});
  fs.rmSync(temp, { recursive: true, force: true });
}
