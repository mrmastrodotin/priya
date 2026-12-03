// Live acceptance test for multi-step orchestration.
// Usage: node scratch/task-acceptance.mjs "task text"
import WebSocket from "ws";

const url = process.env.SMOKE_URL ?? "ws://127.0.0.1:3001";
const text = process.argv[2] ?? "List my Downloads folder and tell me the 5 largest files.";
const ws = new WebSocket(url);
const started = Date.now();
const seen = [];

const timer = setTimeout(() => {
  console.error("\n[timeout] no completion in 240 s");
  process.exit(1);
}, 240_000);

const stamp = () => `+${((Date.now() - started) / 1000).toFixed(1)}s`;

ws.on("open", () => {
  console.log(`[${stamp()}] connected → sending task:\n  "${text}"\n`);
  ws.send(JSON.stringify({ type: "chat", text }));
});

ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  seen.push(m.type);
  if (m.type === "delta") {
    process.stdout.write(m.text);
    return;
  }
  const brief = { ...m };
  delete brief.type;
  for (const k of Object.keys(brief)) {
    const v = brief[k];
    if (typeof v === "string" && v.length > 400) brief[k] = `${v.slice(0, 400)}… (${v.length} chars)`;
  }
  console.log(`\n[${stamp()}] <${m.type}>`, JSON.stringify(brief, null, 1));
  if (m.type === "done" || m.type === "error") {
    clearTimeout(timer);
    console.log(`\n=== event types: ${[...new Set(seen)].join(", ")}`);
    console.log(`=== total ${((Date.now() - started) / 1000).toFixed(1)}s`);
    ws.close();
    process.exit(m.type === "done" ? 0 : 1);
  }
});

ws.on("error", (e) => {
  clearTimeout(timer);
  console.error(`[ws error] ${e.message} — is the gateway running on 3001?`);
  process.exit(1);
});
