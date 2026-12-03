// Raw probe: what does a vision model actually return for a grounding prompt?
// Fixture-only; no screen capture, no input.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const model = process.argv[2] ?? "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M";
const image = fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-fixture.png")).toString("base64");
const meta = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-fixture.json"), "utf8"));

const started = Date.now();
const response = await fetch("http://127.0.0.1:11434/api/chat", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model,
    stream: false,
    think: false,
    options: { temperature: 0 },
    messages: [{
      role: "user",
      content: `This screenshot is ${meta.width} by ${meta.height} pixels. Give the pixel-centre coordinate of each control as x,y in that same image pixel space. Controls: the Settings button, the search notes box, the New Note button. Reply only with JSON: {"targets":[{"label":"...","x":0,"y":0}]}`,
      images: [image],
    }],
  }),
  signal: AbortSignal.timeout(180_000),
});
const payload = await response.json();
console.log(`seconds: ${((Date.now() - started) / 1000).toFixed(1)}`);
console.log("raw content:\n" + String(payload.message?.content ?? JSON.stringify(payload)).slice(0, 2000));
