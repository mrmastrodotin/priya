// Forget-command test: say something fact-worthy, then "forget this conversation",
// wait past the idle timer, and verify nothing was stored.
// Usage: node scripts/ws-forget-test.mjs [ws://host:port]
import WebSocket from "ws";

const url = process.argv[2] ?? "ws://127.0.0.1:8080";
const ws = new WebSocket(url);
const state = { phase: "connect" };

const timer = setTimeout(() => {
  console.error(`\n[timeout] during phase: ${state.phase}`);
  process.exit(1);
}, 150_000);

function send(obj) {
  ws.send(JSON.stringify(obj));
}

ws.on("open", () => {
  state.phase = "chat1";
  console.log("[forget-test] connected; saying something fact-worthy…");
  send({ type: "chat", text: "I love teaching beginners, and one day I want to earn ₹500-1000 a day from it. One short line back." });
});

ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === "done" && state.phase === "chat1") {
    state.phase = "forget";
    console.log("[forget-test] reply received; issuing forget command…");
    send({ type: "chat", text: "forget this conversation" });
  } else if (m.type === "info" && state.phase === "forget") {
    state.phase = "waiting";
    console.log(`[forget-test] gateway said: "${m.message}" — waiting 15 s past the idle timer…`);
    setTimeout(() => {
      clearTimeout(timer);
      console.log("[forget-test] done. Now check /api/facts — no teaching/goal fact should exist.");
      ws.close();
      process.exit(0);
    }, 15_000);
  } else if (m.type === "error") {
    console.error(`\n[error] ${m.message}`);
    process.exit(1);
  }
});

ws.on("error", (e) => {
  console.error(`\n[ws error] ${e.message}`);
  process.exit(1);
});
