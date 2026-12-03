// Reminder test: set a reminder ~70 s out, stay connected, expect the
// {type:"reminder"} event (and speak audio) when it fires.
// Usage: node scripts/ws-reminder-test.mjs [ws://host:port]
import fs from "node:fs";
import WebSocket from "ws";

const url = process.argv[2] ?? "ws://127.0.0.1:3000";
const ws = new WebSocket(url);
const state = { phase: "connect" };

const timer = setTimeout(() => {
  console.error(`\n[timeout] during phase: ${state.phase}`);
  process.exit(1);
}, 300_000);

ws.on("open", () => {
  state.phase = "set";
  console.log("[reminder-test] connected; setting a reminder for ~70 s from now…");
  ws.send(JSON.stringify({ type: "chat", text: "remind me in 1 minute to check the exam paper" }));
});

ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === "memory" && state.phase === "set") {
    state.phase = "waiting";
    console.log(`[gateway] 🧠 ${m.message}`);
    console.log("[reminder-test] waiting 90 s for the reminder to fire…");
    setTimeout(() => {
      clearTimeout(timer);
      console.error("\n[fail] reminder never fired within 90 s");
      process.exit(1);
    }, 90_000);
  } else if (m.type === "reminder" && state.phase === "waiting") {
    clearTimeout(timer);
    console.log(`\n✅ REMINDER FIRED: "${m.text}"`);
    state.phase = "speak";
    setTimeout(() => {
      console.log("[reminder-test] finished.");
      ws.close();
      process.exit(0);
    }, 15_000);
  } else if (m.type === "speak" && state.phase === "speak") {
    const out = "D:/priya/scratch/reminder-voice.wav";
    fs.writeFileSync(out, Buffer.from(m.audio, "base64"));
    console.log(`[reminder-test] spoken reminder saved: ${out}`);
    clearTimeout(timer);
    ws.close();
    process.exit(0);
  } else if (m.type === "error") {
    clearTimeout(timer);
    console.error(`\n[error] ${m.message}`);
    process.exit(1);
  }
});

ws.on("error", (e) => {
  console.error(`\n[ws error] ${e.message}`);
  process.exit(1);
});
