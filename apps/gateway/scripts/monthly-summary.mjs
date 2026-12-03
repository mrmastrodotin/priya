// Monthly summary: condense one month's diary episodes into a single entry.
// Usage: node scripts/monthly-summary.mjs [YYYY-MM]   (default: current month)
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
const model = env.OLLAMA_MODEL ?? "defyma85/gemma-4-E4B-it-ultra-uncensored-heretic-Q4_K_M_gguf";
const embedModel = env.OLLAMA_EMBED_MODEL ?? "all-minilm:l6-v2";

const month = process.argv[2] ?? new Date().toISOString().slice(0, 7);
const db = new DatabaseSync(`${root}/data/priya.db`);

const episodes = db
  .prepare("SELECT summary, created_at FROM episodes WHERE kind = 'chat' AND created_at LIKE ? ORDER BY created_at")
  .all(`${month}%`);

if (episodes.length < 2) {
  console.log(`month ${month}: only ${episodes.length} episode(s) — not enough to condense.`);
  process.exit(0);
}

console.log(`condensing ${episodes.length} episodes from ${month}…`);

const convo = episodes.map((e) => `- [${e.created_at.slice(0, 10)}] ${e.summary}`).join("\n");
const res = await fetch(`${host}/api/chat`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  signal: AbortSignal.timeout(180_000),
  body: JSON.stringify({
    model,
    stream: false,
    think: false,
    format: {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
    },
    messages: [
      {
        role: "system",
        content:
          "You condense Priya's episodic diary into one monthly entry. 2–4 sentences, third person, past tense — what the owner worked on, cared about, and how things changed over the month. Output only the JSON object.",
      },
      { role: "user", content: `Diary entries for ${month}:\n${convo}` },
    ],
  }),
});
if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
const raw = String((await res.json()).message?.content ?? "");
let summary = "";
try {
  summary = String(JSON.parse(raw).summary ?? "").trim();
} catch {
  summary = raw.trim(); // tolerate a model that answered in plain text
}
summary = summary.slice(0, 600);
if (!summary) throw new Error("empty summary from model");

const embRes = await fetch(`${host}/api/embed`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: embedModel, input: summary }),
});
const emb = (await embRes.json()).embeddings?.[0];
if (!emb) throw new Error("embedding failed");
const buf = Buffer.from(new Float32Array(emb).buffer);

const now = new Date().toISOString();
const info = db
  .prepare("INSERT INTO episodes (summary, embedding, kind, source_chat, created_at) VALUES (?, ?, 'monthly', ?, ?)")
  .run(summary, buf, `monthly summary for ${month}`, now);
console.log(`stored monthly episode #${info.lastInsertRowid}: "${summary}"`);
