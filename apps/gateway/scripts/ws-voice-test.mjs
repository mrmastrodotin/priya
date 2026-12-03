// Phase 5 voice round-trip test:
//   TTS the question → send as {type:"voice"} → Priya answers → speak audio saved.
// Usage: node scripts/ws-voice-test.mjs [ws://host:port] [question]
import fs from "node:fs";
import WebSocket from "ws";

const url = process.argv[2] ?? "ws://127.0.0.1:8081";
const question = process.argv[3] ?? "What is my name?";
const voiceUrl = process.env.VOICE_URL ?? "http://127.0.0.1:8100";

const ttsRes = await fetch(`${voiceUrl}/tts`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text: question }),
});
if (!ttsRes.ok) {
  console.error(`[voice-test] TTS failed: HTTP ${ttsRes.status} — is the voice service running?`);
  process.exit(1);
}
const questionWav = Buffer.from(await ttsRes.arrayBuffer());
console.log(`[voice-test] question TTS: ${questionWav.length} bytes`);

const ws = new WebSocket(url);
let reply = "";
const timer = setTimeout(() => {
  console.error("\n[timeout]");
  process.exit(1);
}, 420_000);

ws.on("open", () => {
  console.log(`[voice-test] sending voice message: "${question}"`);
  ws.send(JSON.stringify({ type: "voice", audio: questionWav.toString("base64") }));
});

ws.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === "info") console.log(`[gateway] ${m.message}`);
  else if (m.type === "delta") {
    reply += m.text;
    process.stdout.write(m.text);
  } else if (m.type === "done") {
    console.log(`\n[voice-test] reply complete (${reply.trim().length} chars) — waiting for speak audio…`);
  } else if (m.type === "speak") {
    clearTimeout(timer);
    const out = "D:/priya/scratch/priya-answer.wav";
    fs.writeFileSync(out, Buffer.from(m.audio, "base64"));
    console.log(`[voice-test] speak audio saved: ${out} (${m.audio.length} b64 chars)`);
    ws.close();
    process.exit(reply.trim() ? 0 : 1);
  } else if (m.type === "error") {
    clearTimeout(timer);
    console.error(`\n[error] ${m.message}`);
    process.exit(1);
  }
});

ws.on("error", (e) => {
  clearTimeout(timer);
  console.error(`\n[ws error] ${e.message}`);
  process.exit(1);
});
