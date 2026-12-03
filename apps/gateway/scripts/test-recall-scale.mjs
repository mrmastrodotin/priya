// Scale/decay test for hybrid episode recall: insert N synthetic episodes
// (kind='synthetic', dates spread back over ~2 years). Restart the gateway
// afterwards so boot-time backfill populates vec0/FTS5, then run a chat and
// watch the `recall:` log lines.
// Usage: node scripts/test-recall-scale.mjs [count]
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = fileURLToPath(new URL("../../..", import.meta.url));
function loadDotEnv() {
  try {
    const out = {};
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
const env = { ...loadDotEnv(), ...process.env };
const host = (env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
const embedModel = env.OLLAMA_EMBED_MODEL ?? "all-minilm:l6-v2";
const N = Number(process.argv[2] ?? 120);

const TOPICS = [
  "Owner cooked sambar rice for dinner and watched a cricket match highlights reel.",
  "Owner cleaned the desk and reorganized study notes into a new folder system.",
  "Owner had a long call with a college friend about weekend plans.",
  "Owner browsed laptop cooling pads but did not buy one yet.",
  "Owner practiced guitar chords for twenty minutes after dinner.",
  "Owner complained about slow Wi-Fi during an online lecture.",
  "Owner drank three cups of tea and finished an assignment late at night.",
  "Owner went for a short walk in the evening and listened to a podcast.",
  "Owner read about OSI layers and said the transport layer made sense finally.",
  "Owner saved a YouTube video about router configuration to watch later.",
  "Owner helped a classmate debug a Python script for their lab record.",
  "Owner woke up late and skipped the morning study session.",
];
// Keyword-probe decoy (exact old name — should surface via FTS despite age):
const KEYWORD_EPISODE =
  "Owner discussed the Telegram Drive app storage plan and scheduled a meeting with Ravi at 5 pm about the file upload flow.";

async function embed(text) {
  const res = await fetch(`${host}/api/embed`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: embedModel, input: text.slice(0, 2000) }),
  });
  if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
  return Buffer.from(new Float32Array((await res.json()).embeddings[0]).buffer);
}

const db = new DatabaseSync(`${root}/data/priya.db`);
const ins = db.prepare(
  "INSERT INTO episodes (summary, embedding, kind, source_chat, created_at) VALUES (?, ?, 'synthetic', NULL, ?)",
);
let n = 0;
for (let i = 0; i < N; i++) {
  const summary = i === Math.floor(N / 2) ? KEYWORD_EPISODE : `${TOPICS[i % TOPICS.length]} (session log ${i})`;
  const daysAgo = 3 + i * 5; // spread ~2 years back
  const created = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const emb = await embed(summary);
  ins.run(summary, emb, created);
  n++;
}
console.log(`inserted ${n} synthetic episodes (oldest ~${Math.round((3 + N * 5) / 30)} months back)`);
console.log("restart the gateway now so boot-time backfill indexes them, then run a chat");
