// Compares prompt/format variants to find the one LFM3-VL answers most
// consistently. Fixture-only; no capture, no input.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const model = process.argv[2] ?? "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M";
const meta = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-fixture.json"), "utf8"));
const image = fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-fixture.png")).toString("base64");
const W = meta.width;
const H = meta.height;

const VARIANTS = [
  {
    name: "pixels + no grammar",
    system: "You are a local visual observer. Describe layout and visible elements honestly. Return at most 12 targets with pixel centres in this exact image coordinate space. Return JSON {description:string,targets:[{label:string,x:number,y:number}]}.",
    format: null,
  },
  {
    name: "pixels + grammar",
    system: "You are a local visual observer. Describe layout and visible elements honestly. Return at most 12 targets with pixel centres in this exact image coordinate space. Return JSON {description:string,targets:[{label:string,x:number,y:number}]}.",
    format: { type: "object", properties: { description: { type: "string" }, targets: { type: "array", items: { type: "object", properties: { label: { type: "string" }, x: { type: "number" }, y: { type: "number" } }, required: ["label", "x", "y"] } } }, required: ["description", "targets"] },
  },
  {
    name: "normalized + grammar",
    system: "You are a local visual observer. Report each target as x and y on a 0-1000 grid, where 0 is the left/top edge and 1000 the right/bottom edge. Return at most 12 targets. Return JSON {description:string,targets:[{label:string,x:number,y:number}]}.",
    format: { type: "object", properties: { description: { type: "string" }, targets: { type: "array", items: { type: "object", properties: { label: { type: "string" }, x: { type: "number" }, y: { type: "number" } }, required: ["label", "x", "y"] } } }, required: ["description", "targets"] },
  },
];

function targetsOf(text) {
  const out = [];
  const pattern = /\{\s*"label"\s*:\s*"([^"\\]{0,200})"\s*,\s*"x"\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*"y"\s*:\s*(-?\d+(?:\.\d+)?)\s*\}/g;
  for (const m of text.matchAll(pattern)) out.push({ label: m[1], x: Number(m[2]), y: Number(m[3]) });
  return out;
}

for (const variant of VARIANTS) {
  const started = Date.now();
  const body = {
    model, stream: false, think: false, options: { temperature: 0 },
    messages: [
      { role: "system", content: variant.system },
      { role: "user", content: `Owner task: Open the Settings button, then click the search box and type a query.\nImage dimensions: ${W} by ${H}.`, images: [image] },
    ],
    ...(variant.format ? { format: variant.format } : {}),
  };
  const response = await fetch("http://127.0.0.1:11434/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(180_000),
  });
  const payload = await response.json();
  const content = String(payload.message?.content ?? "");
  const targets = targetsOf(content);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  // Score both interpretations and report whichever fits.
  const score = (factorX, factorY) => {
    let hits = 0;
    for (const want of meta.targets) {
      if (targets.some((t) => Math.hypot(t.x * factorX - want.x, t.y * factorY - want.y) <= 40)) hits++;
    }
    return hits;
  };
  const asPixels = score(1, 1);
  const asNormalized = score(W / 1000, H / 1000);

  console.log(`\n=== ${variant.name} (${seconds}s) targets=${targets.length}`);
  console.log(`  pixels: ${asPixels}/3   normalized1000: ${asNormalized}/3`);
  console.log(`  raw: ${content.slice(0, 300)}`);
}
