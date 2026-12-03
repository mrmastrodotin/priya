// Nightly consolidation, runnable standalone (e.g. Windows Task Scheduler):
//   npm run nightly
// Also runs automatically inside the gateway at NIGHTLY_HOUR (default 3 AM).
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../src/memory.js";
import { consolidateMemory } from "../src/consolidate.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));
function loadDotEnv() {
  try {
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(`${root}/.env`, "utf8").split(/\r?\n/)) {
      if (line.trim().startsWith("#")) continue;
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2];
    }
    return out;
  } catch {
    return {};
  }
}
loadDotEnv(); // not strictly needed, but keeps behaviour identical to the gateway

const log = (msg: string): void =>
  console.log(`[${new Date().toLocaleTimeString("en-IN", { hour12: false })}] ${msg}`);

const memory = new MemoryStore(`${root}/data/priya.db`);
const result = consolidateMemory(memory, log);
console.log(
  `nightly done: ${result.merged} fact(s) merged, ${result.archived} episode(s) archived, backup: ${result.backupPath ?? "FAILED"}`,
);
