// Phase 0 benchmark: load time, first-token latency, tok/s on a realistic reply.
// Usage: node scripts/benchmark.mjs  (reads .env at the repo root; OLLAMA_HOST env wins)
import fs from "node:fs";
import { fileURLToPath } from "node:url";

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
const numCtx = Number(env.OLLAMA_NUM_CTX ?? 4096);

console.log(`benchmark: ${model} @ ${host} (num_ctx=${numCtx})`);

async function run(label, numPredict) {
  const t0 = Date.now();
  let firstTokenMs = -1;
  const res = await fetch(`${host}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(300_000),
    body: JSON.stringify({
      model,
      stream: true,
      think: false,
      keep_alive: env.OLLAMA_KEEP_ALIVE ?? "30m",
      options: { num_ctx: numCtx, num_predict: numPredict },
      messages: [
        {
          role: "user",
          content:
            "Explain subnetting in computer networks to a beginner in a friendly tone, in about 300 words. Start with a simple analogy, then one example.",
        },
      ],
    }),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let done = null;
  outer: while (true) {
    const { value, done: eof } = await reader.read();
    if (eof) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const obj = JSON.parse(line);
      if (obj.error) throw new Error(obj.error);
      if (obj.message?.content && firstTokenMs < 0) firstTokenMs = Date.now() - t0;
      if (obj.done) {
        done = obj;
        break outer;
      }
    }
  }
  if (!done) throw new Error("stream ended without done");
  const ms = (ns) => Math.round(ns / 1e6);
  const evalTps = done.eval_count && done.eval_duration
    ? ((done.eval_count / (done.eval_duration / 1e9))).toFixed(1)
    : "0";
  const promptTps = done.prompt_eval_count && done.prompt_eval_duration
    ? ((done.prompt_eval_count / (done.prompt_eval_duration / 1e9))).toFixed(1)
    : "0";
  console.log(
    JSON.stringify({
      label,
      wallMs: Date.now() - t0,
      firstTokenMs,
      loadMs: ms(done.load_duration ?? 0),
      promptEvalTokens: done.prompt_eval_count ?? 0,
      promptTps,
      evalTokens: done.eval_count ?? 0,
      evalTps,
    }),
  );
}

await run("warmup (small reply)", 40);
await run("realistic reply (~300 tok)", 400);
await run("realistic reply, hot model", 400);
console.log("benchmark complete");
