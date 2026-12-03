// Tools + skills end-to-end test (multi-turn, one connection):
// 1. create_doc via tool loop   2. send_whatsapp fallback link
// 3. learn skill (self-creation) 4. use skill
// Usage: node scripts/ws-tools-test.mjs [ws://host:port]
import WebSocket from "ws";

const url = process.argv[2] ?? "ws://127.0.0.1:8081";
const ws = new WebSocket(url);
const state = { phase: "connect" };
const steps = [
  { send: "Please make a document titled Study Plan with three short lines about practising subnetting daily.", label: "create_doc" },
  { send: "Now send a whatsapp message saying: Priya test ping", label: "whatsapp" },
  { send: "learn skill: greeting — greet the owner warmly in one friendly line whenever used", label: "learn skill" },
  { send: "use skill greeting", label: "use skill" },
];
let step = 0;

const timer = setTimeout(() => {
  console.error(`\n[timeout] during phase: ${state.phase}`);
  process.exit(1);
}, 420_000);

ws.on("open", () => {
  console.log(`[tools-test] connected to ${url}`);
  next();
});

function next() {
  if (step >= steps.length) return;
  const s = steps[step++];
  state.phase = s.label;
  console.log(`\n[tools-test] >>> (${s.label}) ${s.send}`);
  ws.send(JSON.stringify({ type: "chat", text: s.send }));
}

ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === "info") console.log(`[gateway] ${m.message}`);
  else if (m.type === "memory") console.log(`[gateway] 🧠 ${m.message}`);
  else if (m.type === "delta") process.stdout.write(m.text);
  else if (m.type === "error") {
    console.error(`\n[error] ${m.message}`);
    process.exit(1);
  } else if (m.type === "done") {
    if (step < steps.length) setTimeout(next, 900);
    else {
      clearTimeout(timer);
      console.log("\n[tools-test] finished — verify: data/exports/*.md, prompts/skills/greeting.md, log tool lines.");
      ws.close();
      process.exit(0);
    }
  }
});

ws.on("error", (e) => {
  console.error(`\n[ws error] ${e.message}`);
  process.exit(1);
});
