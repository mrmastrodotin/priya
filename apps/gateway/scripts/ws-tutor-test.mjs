// Tutor-mode end-to-end test: quiz start → answer → grade → stop → summary.
// Usage: node scripts/ws-tutor-test.mjs [ws://host:port]
import WebSocket from "ws";

const url = process.argv[2] ?? "ws://127.0.0.1:8081";
const ws = new WebSocket(url);
const state = { phase: "connect" };
const steps = [
  { send: "quiz me on subnetting", label: "quiz start" },
  { send: "A /24 subnet mask means 24 network bits and 8 host bits, right?", label: "answer 1" },
  { send: "stop quiz", label: "quiz stop" },
];
let step = 0;

const timer = setTimeout(() => {
  console.error(`\n[timeout] during phase: ${state.phase}`);
  process.exit(1);
}, 240_000);

function send(obj) {
  ws.send(JSON.stringify(obj));
}

ws.on("open", () => {
  console.log(`[tutor-test] connected to ${url}`);
  next();
});

function next() {
  if (step >= steps.length) return;
  const s = steps[step++];
  state.phase = s.label;
  console.log(`\n[tutor-test] >>> ${s.send}`);
  send({ type: "chat", text: s.send });
}

ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === "info") {
    console.log(`[gateway] ${m.message}`);
  } else if (m.type === "memory") {
    console.log(`[gateway] 🧠 ${m.message}`);
  } else if (m.type === "done") {
    console.log(`  (${m.stats.evalTokens} tok @ ${m.stats.evalTps} tok/s)`);
    if (step < steps.length) {
      setTimeout(next, 700); // let the UI-paced chat breathe
    } else {
      state.phase = "waiting-extraction";
      console.log("\n[tutor-test] conversation done — waiting 15 s for extraction…");
      setTimeout(() => {
        clearTimeout(timer);
        console.log("[tutor-test] finished. Check /api/facts for a study-progress fact.");
        ws.close();
        process.exit(0);
      }, 15_000);
    }
  } else if (m.type === "error") {
    console.error(`\n[error] ${m.message}`);
    process.exit(1);
  }
});

ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === "delta") process.stdout.write(m.text);
});

ws.on("error", (e) => {
  console.error(`\n[ws error] ${e.message}`);
  process.exit(1);
});
