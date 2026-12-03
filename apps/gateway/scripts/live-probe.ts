/**
 * Manual probe for the Phase 8 live layer — makes REAL network calls.
 * Use to check a feed end-to-end: npm run live-probe   (in apps/gateway)
 */
import { fetchWiki, fetchDefinition, safeGet, pullFeed, renderFeed, LiveStore } from "../src/live.js";

const log = (m: string): void => console.log("  " + m);
const store = new LiveStore(`${process.cwd().replace(/[\\/]apps[\\/]gateway$/, "")}/data/live.db`);

const feeds = ["weather", "news_in", "hn", "sec", "cricket", "holidays"] as const;
for (const id of feeds) await pullFeed(store, id, log);
for (const id of feeds) {
  const r = renderFeed(store, id);
  console.log(`${id}: ${r ? r.text.split("\n").slice(1, 3).join(" | ").slice(0, 150) : "(no data)"}`);
}

console.log("WIKI:", (await fetchWiki("Turing_machine")).lines[0].slice(0, 140));
console.log("DEFINE:", (await fetchDefinition("cognitive")).lines[0].slice(0, 140));

for (const bad of ["http://api.open-meteo.com/v1/x", "https://evil.example.com/x", "https://127.0.0.1:11434/x"]) {
  try {
    await safeGet(bad);
    console.log(`GUARD MISS: ${bad} was allowed!`);
  } catch (err) {
    console.log(`GUARD ok (${bad}): ${(err as Error).message}`);
  }
}
