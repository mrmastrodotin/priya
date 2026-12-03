// End-to-end check at the owner's real screen geometry: build a capture at the
// exact size a full-screen grab would produce, run the real locateControl()
// path through the real local model, and report the pixel the agent would click.
//
// This exercises the full chain: model 0-1000 grid -> capture pixels -> the
// integers handed to mcp.computer.computer. No real screen is captured and no
// mouse or keyboard input is performed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { locateControl } from "../src/agent/vision.js";

// The owner machine: 1536x864 logical at 125%, i.e. 1920x1080 physical.
const W = 1920;
const H = 1080;

// Controls at known physical-pixel centres.
const CONTROLS = [
  { label: "Settings button", x: 195, y: 990 },
  { label: "search notes box", x: 720, y: 150 },
  { label: "New Note button", x: 1590, y: 150 },
];

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect width="${W}" height="${H}" fill="#e8eaee"/>
  <rect width="${W}" height="84" fill="#1f2430"/>
  <text x="36" y="54" font-family="sans-serif" font-size="30" font-weight="600" fill="#ffffff">Notes</text>
  <rect x="0" y="84" width="390" height="${H - 84}" fill="#ffffff"/>
  <text x="42" y="165" font-family="sans-serif" font-size="24" fill="#4b5563">All Notes</text>
  <text x="42" y="231" font-family="sans-serif" font-size="24" fill="#4b5563">Favourites</text>
  <rect x="${CONTROLS[1].x - 285}" y="${CONTROLS[1].y - 33}" width="570" height="66" fill="#ffffff" stroke="#c7ccd6" stroke-width="3"/>
  <text x="${CONTROLS[1].x - 261}" y="${CONTROLS[1].y + 9}" font-family="sans-serif" font-size="24" fill="#9aa2b1">Search notes</text>
  <rect x="${CONTROLS[2].x - 143}" y="${CONTROLS[2].y - 36}" width="286" height="72" fill="#0f766e"/>
  <text x="${CONTROLS[2].x - 55}" y="${CONTROLS[2].y + 10}" font-family="sans-serif" font-size="24" font-weight="600" fill="#ffffff">New Note</text>
  <rect x="${CONTROLS[0].x - 143}" y="${CONTROLS[0].y - 33}" width="286" height="66" fill="#e2e5ea"/>
  <text x="${CONTROLS[0].x - 46}" y="${CONTROLS[0].y + 9}" font-family="sans-serif" font-size="24" fill="#1f2430">Settings</text>
</svg>`;

const file = path.join(os.tmpdir(), "priya-e2e-1920.png");
await sharp(Buffer.from(svg)).png().toFile(file);
const meta = await sharp(file).metadata();
console.log(`fixture ${meta.width}x${meta.height} (a full-screen capture on a 1920x1080 display)`);
const data = fs.readFileSync(file).toString("base64");
const signal = new AbortController().signal;

let hits = 0;
for (const control of CONTROLS) {
  const started = Date.now();
  const found = await locateControl({ data, mimeType: "image/png", width: meta.width!, height: meta.height! }, control.label, { signal });
  const ms = Date.now() - started;
  if (!found) { console.log(`  ${control.label}: NOT FOUND (${ms}ms)`); continue; }
  const distance = Math.hypot(found.x - control.x, found.y - control.y);
  const ok = distance <= 60;
  if (ok) hits++;
  console.log(`  ${control.label}: model said (${found.x},${found.y}); want (${control.x},${control.y}); ${Math.round(distance)}px ${ok ? "HIT" : "MISS"} (${ms}ms)`);
  if (ok) console.log(`    -> the agent would click (${found.x}, ${found.y}) — passed to the provider unchanged`);
}
console.log(`\nend-to-end at ${W}x${H}: ${hits}/${CONTROLS.length} controls located within 60px`);
process.exit(hits === CONTROLS.length ? 0 : 1);
