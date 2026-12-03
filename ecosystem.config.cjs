const path = require("node:path");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const gateway = path.resolve(__dirname, "apps/gateway");
const localRequire = createRequire(path.join(gateway, "package.json"));
module.exports = { apps: [{
  name: "personal-agent",
  cwd: gateway,
  script: path.join(gateway, "src/index.ts"),
  interpreter: process.execPath,
  node_args: ["--import", pathToFileURL(localRequire.resolve("tsx")).href],
  instances: 1,
  exec_mode: "fork",
  watch: false,
  autorestart: true,
  max_restarts: 10,
  min_uptime: "10s",
  restart_delay: 3000,
  shutdown_with_message: true,
  kill_timeout: 12000,
  out_file: path.join(__dirname, "logs/agent-out.log"),
  error_file: path.join(__dirname, "logs/agent-error.log"),
  time: true,
  merge_logs: true,
  env: { NODE_ENV: "production" },
}] };
