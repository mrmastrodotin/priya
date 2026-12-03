// Remove all synthetic test episodes (and their vec0/FTS5 index rows) cleanly.
// Usage: node scripts/clean-synthetic-episodes.mjs
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getLoadablePath } from "sqlite-vec";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const env = {};
try {
  for (const line of fs.readFileSync(`${root}/.env`, "utf8").split(/\r?\n/)) {
    if (line.trim().startsWith("#")) continue;
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
} catch {}
const dbPath = `${root}/data/priya.db`;

// If the gateway is running, it holds the DB in WAL mode — read/write still works.
const db = new DatabaseSync(dbPath, { allowExtension: true });
try {
  db.loadExtension(getLoadablePath());
} catch {}

const rows = db
  .prepare("SELECT id, vec_rowid FROM episodes WHERE kind = 'synthetic'")
  .all() ?? [];
let cleaned = 0;
for (const r of rows) {
  try {
    if (r.vec_rowid !== null) db.prepare("DELETE FROM vec_episodes WHERE rowid = ?").run(BigInt(r.vec_rowid));
  } catch {}
  try {
    db.prepare("DELETE FROM fts_episodes WHERE rowid = ?").run(r.id);
  } catch {}
  cleaned++;
}
db.prepare("DELETE FROM episodes WHERE kind = 'synthetic'").run();
console.log(`removed ${cleaned} synthetic episodes (with index rows)`);
