// GUI-grounding check: does the vision model find real click targets with
// usable pixel coordinates? This is what the browser/desktop agent loop needs,
// and it is the one thing OCR fixtures never measure.
//
// Fixture-only: a chart action renders a synthetic "app window" PNG. No real
// screen is captured and no input is performed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeLocalImage } from "../src/agent/vision.js";

const model = process.argv[2] ?? process.env.OLLAMA_OCR_MODEL ?? "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M";
process.env.OLLAMA_OCR_MODEL = model;

const fixture = path.join(os.tmpdir(), "priya-grounding-fixture.png");
if (!fs.existsSync(fixture)) {
  console.error(`Missing fixture image: ${fixture}\nGenerate it with scripts/grounding-fixture.mjs first.`);
  process.exit(2);
}
const data = fs.readFileSync(fixture).toString("base64");
const controller = new AbortController();
const context = { signal: controller.signal };

// Targets are placed by grounding-fixture.mjs at known pixel centres.
const expected = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-fixture.json"), "utf8")) as {
  width: number; height: number;
  targets: Array<{ label: string; x: number; y: number }>;
};

const started = Date.now();
let observation;
try {
  observation = await describeLocalImage(
    { data, mimeType: "image/png", width: expected.width, height: expected.height },
    "Open the Settings button, then click the search box and type a query.",
    context,
  );
} catch (error) {
  console.error(`FAIL ${model}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const seconds = (Date.now() - started) / 1000;

// A hit is a returned target within 40 px of a real control centre.
const TOLERANCE = 40;
const hits: string[] = [];
const misses: string[] = [];
for (const want of expected.targets) {
  const match = observation.targets.find((target) => Math.hypot(target.x - want.x, target.y - want.y) <= TOLERANCE);
  if (match) hits.push(`${want.label} (±${Math.round(Math.hypot(match.x - want.x, match.y - want.y))}px)`);
  else misses.push(want.label);
}
const spurious = observation.targets.filter((target) => !expected.targets.some((want) => Math.hypot(target.x - want.x, target.y - want.y) <= TOLERANCE));

console.log(JSON.stringify({
  model,
  seconds,
  description: observation.description.slice(0, 300),
  targetsReturned: observation.targets.length,
  controlsFound: `${hits.length}/${expected.targets.length}`,
  hits,
  misses,
  spuriousTargets: spurious.map((target) => `${target.label} @ ${Math.round(target.x)},${Math.round(target.y)}`),
}, null, 1));

const recall = hits.length / expected.targets.length;
process.exit(recall >= 0.66 && observation.targets.length <= 12 ? 0 : 1);
