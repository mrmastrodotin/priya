// End-to-end smoke test: connect to the gateway, send one chat, print the streamed reply.
// Usage: node scripts/ws-smoke.mjs [ws://host:port]  (default ws://127.0.0.1:8080)
import WebSocket from "ws";

const url = process.argv[2] ?? process.env.SMOKE_URL ?? "ws://127.0.0.1:8080";
const CHAT_TEXT = process.argv[3] ?? "Hi Priya! In one or two lines: who are you?";
const ws = new WebSocket(url);
let text = "";

const timer = setTimeout(() => {
  console.error("\n[timeout] no completion in 120 s");
  process.exit(1);
}, 120_000);

ws.on("open", () => {
  console.log(`[smoke] connected to ${url}, sending chat…`);
  ws.send(JSON.stringify({ type: "chat", text: CHAT_TEXT }));
});

ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === "delta") {
    text += m.text;
    process.stdout.write(m.text);
  } else if (m.type === "done") {
    clearTimeout(timer);
    console.log(
      `\n[done] ${m.stats.evalTokens} tok @ ${m.stats.evalTps} tok/s · first token ${m.stats.firstTokenMs} ms · total ${m.stats.totalMs} ms`,
    );
    ws.close();
    process.exit(text ? 0 : 1);
  } else if (m.type === "error") {
    clearTimeout(timer);
    console.error(`\n[error] ${m.message}`);
    process.exit(1);
  }
});

ws.on("error", (e) => {
  clearTimeout(timer);
  console.error(`\n[ws error] ${e.message} — is the gateway running?`);
  process.exit(1);
});
