// Single-target grounding: one control per query instead of a batch. Small
// vision models lose recall when asked for several targets at once.
// Fixture-only; no capture, no input.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const model = process.argv[2] ?? "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M";
const meta = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-fixture.json"), "utf8"));
const image = fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-fixture.png")).toString("base64");
const W = meta.width;
const H = meta.height;

function firstTarget(text) {
  const pattern = /\{\s*"label"\s*:\s*"([^"\\]{0,200})"\s*,\s*"x"\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*"y"\s*:\s*(-?\d+(?:\.\d+)?)\s*\}/;
  const match = pattern.exec(text);
  if (!match) return null;
  return { label: match[1], x: Number(match[2]), y: Number(match[3]) };
}

const FORMAT = { type: "object", properties: {
  label: { type: "string" }, x: { type: "number" }, y: { type: "number" },
}, required: ["label", "x", "y"] };

let hits = 0;
let totalMs = 0;
for (const want of meta.targets) {
  const started = Date.now();
  const response = await fetch("http://127.0.0.1:11434/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, stream: false, think: false, options: { temperature: 0 }, format: FORMAT,
      messages: [
        { role: "system", content: "You are a local visual observer locating one UI control. Report its centre as x and y on a 0-1000 grid, where 0 is the left/top edge and 1000 the right/bottom edge. Return JSON {label:string,x:number,y:number}." },
        { role: "user", content: `Locate the ${want.label} in this ${W}x${H} screenshot.`, images: [image] },
      ],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const payload = await response.json();
  const content = String(payload.message?.content ?? "");
  const target = firstTarget(content);
  const ms = Date.now() - started;
  totalMs += ms;
  if (!target) { console.log(`  ${want.label}: NO TARGET  raw=${content.slice(0, 160)}`); continue; }
  const px = { x: (target.x / 1000) * W, y: (target.y / 1000) * H };
  const distance = Math.hypot(px.x - want.x, px.y - want.y);
  const ok = distance <= 40;
  if (ok) hits++;
  console.log(`  ${want.label}: reported (${target.x},${target.y}) → ${Math.round(px.x)},${Math.round(px.y)} vs want ${want.x},${want.y} → ${Math.round(distance)}px ${ok ? "HIT" : "MISS"} (${ms}ms)`);
}
console.log(`\nsingle-target grounding: ${hits}/${meta.targets.length} within 40px, mean ${Math.round(totalMs / meta.targets.length)}ms per query`);
process.exit(hits === meta.targets.length ? 0 : 1);
