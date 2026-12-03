// Determines how a vision model's reported coordinates map to real image
// pixels. Renders the same fixture at several sizes and compares reported
// against known control positions. Fixture-only; no capture, no input.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

const model = process.argv[2] ?? "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M";
const meta = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-fixture.json"), "utf8"));
const source = path.join(os.tmpdir(), "priya-grounding-fixture.png");
const sizes = [[1280, 720], [640, 360], [960, 540]];

/** Pull every {label,x,y} object out of malformed model JSON. */
function extractTargets(text) {
  const found = [];
  const pattern = /\{\s*"label"\s*:\s*"([^"]*)"\s*,\s*"x"\s*:\s*(-?[\d.]+)\s*,\s*"y"\s*:\s*(-?[\d.]+)\s*\}/g;
  for (const match of text.matchAll(pattern)) found.push({ label: match[1], x: Number(match[2]), y: Number(match[3]) });
  return found;
}

for (const [width, height] of sizes) {
  const buffer = await sharp(source).resize(width, height, { fit: "fill" }).png().toBuffer();
  const started = Date.now();
  const response = await fetch("http://127.0.0.1:11434/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, stream: false, think: false, options: { temperature: 0 },
      messages: [{
        role: "user",
        content: `This screenshot is ${width} by ${height} pixels. Give the pixel-centre coordinate of each control as x,y in that same image pixel space. Controls: the Settings button, the search notes box, the New Note button. Reply only with JSON: {"targets":[{"label":"...","x":0,"y":0}]}`,
        images: [buffer.toString("base64")],
      }],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const payload = await response.json();
  const content = String(payload.message?.content ?? "");
  const targets = extractTargets(content);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\n=== ${width}x${height} (${seconds}s) reported ${targets.length} target(s)`);
  for (const want of meta.targets) {
    // Controls scale with the image, so expected positions scale too.
    const ex = (want.x / meta.width) * width;
    const ey = (want.y / meta.height) * height;
    const got = targets.reduce((best, target) => {
      if (!best) return target;
      return Math.hypot(target.x - ex, target.y - ey) < Math.hypot(best.x - ex, best.y - ey) ? target : best;
    }, null);
    if (!got) { console.log(`  ${want.label}: MISSING`); continue; }
    console.log(`  ${want.label}: got (${got.x},${got.y}) want (${Math.round(ex)},${Math.round(ey)}) → x*${(got.x / ex).toFixed(3)} y*${(got.y / ey).toFixed(3)}`);
  }
  if (targets.length !== meta.targets.length) console.log("  raw:", content.slice(0, 400));
}
