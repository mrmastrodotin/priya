// Does adding spatial context to the label fix the misses?
//
// The benchmark's failures were small, adjacent, similar-looking controls. A
// single word ("checkbox") is ambiguous when three sit in a column. This tests
// whether describing position ("the checkbox below the pin note checkbox")
// recovers them, and whether crop-and-locate helps small targets.
//
// Fixture-only; no real input.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { locateControl } from "../src/agent/vision.js";

const bench = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "priya-grounding-bench.json"), "utf8"));
const controls = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "priya-bench-controls.json"), "utf8"));
const png = path.join(os.tmpdir(), "priya-bench-ui.png");
const data = fs.readFileSync(png).toString("base64");
const signal = new AbortController().signal;
const W = 1920, H = 1080;

/** Only retry what failed, and only with a contextual description. */
const RETRIES = [
  { label: "align left toolbar button", hint: "the fourth small square icon in the toolbar, right of the underline icon", region: [60, 84, 320, 130] },
  { label: "share toolbar button", hint: "the small icon at the far right of the title bar, immediately left of the minimize button", region: [1700, 30, 1900, 85] },
  { label: "lock note checkbox", hint: "the second small square checkbox in the content area, below the pin note checkbox", region: [395, 305, 450, 405] },
  { label: "dark mode radio", hint: "the small circular radio button below the two square checkboxes", region: [395, 415, 450, 470] },
  { label: "second note row", hint: "the second white list row from the top, between the first and third rows", region: [540, 560, 1460, 660] },
];

const actual = (label) => controls.find((c) => c.label === label);

function inside(point, control) {
  return Math.abs(point.x - control.x) <= control.w / 2 && Math.abs(point.y - control.y) <= control.h / 2;
}
function distance(point, control) {
  return Math.hypot(point.x - control.x, point.y - control.y);
}

console.log("=== retry with spatial context (no crop) ===\n");
let recovered = 0;
for (const retry of RETRIES) {
  const control = actual(retry.label);
  const t0 = Date.now();
  let found = null;
  try {
    found = await locateControl({ data, mimeType: "image/png", width: W, height: H }, `${retry.label} (${retry.hint})`, { signal });
  } catch (e) {
    console.log(`  FAIL ${retry.label}: ${e instanceof Error ? e.message : String(e)}`);
    continue;
  }
  const ms = Date.now() - t0;
  if (!found) { console.log(`  NO TARGET ${retry.label} (${ms}ms)`); continue; }
  const hit = inside(found, control);
  if (hit) recovered++;
  console.log(`  ${hit ? "RECOVERED" : "STILL MISS"} ${retry.label.padEnd(26)} → (${found.x},${found.y}) ${Math.round(distance(found, control))}px  ${ms}ms`);
}

console.log(`\nwith context: ${recovered}/${RETRIES.length} recovered\n`);

// Crop-and-locate: give the model a small region at high effective resolution,
// then map its answer back to full-image coordinates.
console.log("=== crop-and-locate for small targets ===\n");
let cropRecovered = 0;
for (const retry of RETRIES) {
  const control = actual(retry.label);
  const [x0, y0, x1, y1] = retry.region;
  const crop = await sharp(png).extract({ left: x0, top: y0, width: x1 - x0, height: y1 - y0 }).png().toBuffer();
  const t0 = Date.now();
  let found = null;
  try {
    found = await locateControl({ data: crop.toString("base64"), mimeType: "image/png", width: x1 - x0, height: y1 - y0 }, retry.label, { signal });
  } catch (e) {
    console.log(`  FAIL ${retry.label}: ${e instanceof Error ? e.message : String(e)}`);
    continue;
  }
  const ms = Date.now() - t0;
  if (!found) { console.log(`  NO TARGET ${retry.label} (${ms}ms)`); continue; }
  // Map crop-local pixels back to the full image.
  const mapped = { x: found.x + x0, y: found.y + y0 };
  const hit = inside(mapped, control);
  if (hit) cropRecovered++;
  console.log(`  ${hit ? "RECOVERED" : "STILL MISS"} ${retry.label.padEnd(26)} → crop(${found.x},${found.y}) full(${mapped.x},${mapped.y}) ${Math.round(distance(mapped, control))}px  ${ms}ms`);
}

console.log(`\ncrop-and-locate: ${cropRecovered}/${RETRIES.length} recovered`);
console.log(`\nBaseline for these 5 was 0/5. Context: ${recovered}/5. Crop: ${cropRecovered}/5.`);
