// Inject a controlled test state, then `npm run nightly` is expected to:
//   merge the two study dupes, archive the 100-day-old never-recalled episode,
//   keep the unrelated fact + fresh episode, and create backups/<today>/.
// Usage: tsx scripts/test-nightly.mjs inject|verify|clean
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../src/memory.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const memory = new MemoryStore(`${root}/data/priya.db`);
const mode = process.argv[2] ?? "inject";

if (mode === "inject") {
  memory.create({ category: "study", fact: "Owner is studying computer networks", importance: 0.85 });
  memory.create({ category: "study", fact: "Owner studies computer networks at college", importance: 0.7 });
  memory.create({ category: "like", fact: "Owner likes tea with too much sugar", importance: 0.7 });
  const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
  const res = memory.db
    .prepare("INSERT INTO episodes (summary, kind, created_at) VALUES (?, 'chat', ?)")
    .run("Owner chatted about the weather a long time ago (synthetic).", old);
  console.log(`injected: 3 facts (2 near-dupes) + 1 stale episode #${res.lastInsertRowid}`);
} else if (mode === "verify") {
  const active = memory.listActive(500);
  const study = active.filter((f) => f.category === "study");
  const tea = active.filter((f) => f.fact.includes("tea"));
  const stale = memory.db
    .prepare("SELECT COUNT(*) c FROM episodes WHERE created_at < ? AND kind = 'chat'")
    .get(new Date(Date.now() - 90 * 86_400_000).toISOString());
  console.log(`study facts active: ${study.length} (expect 1 after merge)`);
  study.forEach((f) => console.log(`  [${f.source}] ${f.fact} (superseded_by=${f.superseded_by})`));
  console.log(`tea fact kept: ${tea.length === 1 ? "yes" : "NO — " + tea.length}`);
  console.log(`stale never-recalled chat episodes left: ${stale.c} (expect 0 after archive)`);
} else if (mode === "clean") {
  memory.db
    .prepare("DELETE FROM facts WHERE fact LIKE '%computer networks at college%' OR fact LIKE '%studying computer networks%' OR fact LIKE '%tea with too much sugar%'")
    .run();
  memory.db.prepare("DELETE FROM episodes WHERE summary LIKE '%synthetic%'").run();
  console.log("synthetic test rows removed");
}
