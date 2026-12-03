// Grounding benchmark over many controls, not three.
//
// Generates a dense desktop-like UI with controls of very different sizes
// (tiny toolbar icons through large buttons), then asks the real local vision
// model to locate each one individually and measures the actual error.
//
// Fixture-only: no real screen capture, no mouse or keyboard input.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { locateControl } from "../src/agent/vision.js";

const W = 1920;
const H = 1080;

/** label, x centre, y centre, width, height, and what kind of control it is. */
const controls = [
  // Title bar / toolbar: small targets
  { label: "bold toolbar button", x: 90, y: 104, w: 30, h: 30, kind: "small icon" },
  { label: "italic toolbar button", x: 130, y: 104, w: 30, h: 30, kind: "small icon" },
  { label: "underline toolbar button", x: 170, y: 104, w: 30, h: 30, kind: "small icon" },
  { label: "align left toolbar button", x: 220, y: 104, w: 30, h: 30, kind: "small icon" },
  { label: "share toolbar button", x: 1850, y: 56, w: 34, h: 30, kind: "small icon" },
  { label: "minimize window button", x: 1780, y: 56, w: 34, h: 30, kind: "small icon" },
  { label: "close window button", x: 1868, y: 56, w: 34, h: 30, kind: "small icon" },
  // Sidebar navigation
  { label: "All Notes sidebar item", x: 150, y: 200, w: 240, h: 44, kind: "list item" },
  { label: "Favourites sidebar item", x: 150, y: 256, w: 240, h: 44, kind: "list item" },
  { label: "Trash sidebar item", x: 150, y: 312, w: 240, h: 44, kind: "list item" },
  { label: "Settings sidebar item", x: 150, y: 1000, w: 240, h: 44, kind: "list item" },
  // Tab strip
  { label: "Notes tab", x: 420, y: 150, w: 150, h: 40, kind: "tab" },
  { label: "Tasks tab", x: 580, y: 150, w: 150, h: 40, kind: "tab" },
  { label: "Archive tab", x: 740, y: 150, w: 150, h: 40, kind: "tab" },
  // Search + primary actions: large targets
  { label: "search notes field", x: 1120, y: 240, w: 420, h: 48, kind: "text field" },
  { label: "New Note button", x: 1600, y: 240, w: 220, h: 56, kind: "large button" },
  { label: "Delete button", x: 1600, y: 320, w: 220, h: 56, kind: "large button" },
  { label: "Export button", x: 1600, y: 400, w: 220, h: 56, kind: "large button" },
  // Checkboxes and radios: small targets with text
  { label: "pin note checkbox", x: 420, y: 330, w: 26, h: 26, kind: "checkbox" },
  { label: "lock note checkbox", x: 420, y: 380, w: 26, h: 26, kind: "checkbox" },
  { label: "dark mode radio", x: 420, y: 440, w: 26, h: 26, kind: "radio" },
  // Note rows
  { label: "first note row", x: 1000, y: 520, w: 900, h: 72, kind: "list row" },
  { label: "second note row", x: 1000, y: 610, w: 900, h: 72, kind: "list row" },
  { label: "third note row", x: 1000, y: 700, w: 900, h: 72, kind: "list row" },
  { label: "fourth note row", x: 1000, y: 790, w: 900, h: 72, kind: "list row" },
  // Bottom bar
  { label: "word count label", x: 700, y: 1030, w: 180, h: 30, kind: "label" },
  { label: "Save button", x: 1700, y: 1030, w: 160, h: 48, kind: "large button" },
  { label: "Cancel button", x: 1500, y: 1030, w: 160, h: 48, kind: "large button" },
  // A second, similar-looking button to test disambiguation
  { label: "New Note button in the empty state", x: 700, y: 880, w: 200, h: 52, kind: "duplicate-ish button" },
];

function rect(c) {
  return `<rect x="${c.x - c.w / 2}" y="${c.y - c.h / 2}" width="${c.w}" height="${c.h}" rx="4" fill="${c.fill}" stroke="#b9c0cb" stroke-width="1"/>`;
}
function text(c, size = 18, colour = "#1f2430") {
  return `<text x="${c.x - c.w / 2 + 10}" y="${c.y + size / 3}" font-family="sans-serif" font-size="${size}" fill="${colour}">${c.label}</text>`;
}
function centredText(c, size = 16, colour = "#ffffff") {
  return `<text x="${c.x}" y="${c.y + size / 3}" text-anchor="middle" font-family="sans-serif" font-size="${size}" fill="${colour}">${c.label}</text>`;
}

const styled = controls.map((c) => {
  if (c.kind === "large button" || c.kind === "duplicate-ish button") return rect({ ...c, fill: "#0f766e" }) + centredText(c);
  if (c.kind === "checkbox" || c.kind === "radio") return rect({ ...c, fill: "#ffffff" });
  if (c.kind === "small icon") return rect({ ...c, fill: "#3a4254" }) + `<text x="${c.x}" y="${c.y + 5}" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#ffffff">${c.label.split(" ")[0].slice(0, 3)}</text>`;
  if (c.kind === "tab") return rect({ ...c, fill: "#dfe3e9" }) + centredText(c, 15, "#1f2430");
  if (c.kind === "list row") return rect({ ...c, fill: "#ffffff" }) + text(c, 18) + `<text x="${c.x - c.w / 2 + 10}" y="${c.y + 24}" font-family="sans-serif" font-size="13" fill="#9aa2b1">updated 2026-12-04</text>`;
  if (c.kind === "text field") return rect({ ...c, fill: "#ffffff" }) + `<text x="${c.x - c.w / 2 + 16}" y="${c.y + 6}" font-family="sans-serif" font-size="17" fill="#9aa2b1">Search notes</text>`;
  return rect({ ...c, fill: "#ffffff" }) + text(c, 16);
}).join("\n");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect width="${W}" height="${H}" fill="#e8eaee"/>
  <rect width="${W}" height="84" fill="#1f2430"/>
  <text x="30" y="52" font-family="sans-serif" font-size="24" font-weight="600" fill="#ffffff">Notes</text>
  <rect y="84" width="${W}" height="52" fill="#f6f7f9"/>
  <rect x="0" y="136" width="330" height="${H - 136}" fill="#ffffff"/>
  ${styled}
</svg>`;

const pngPath = path.join(os.tmpdir(), "priya-bench-ui.png");
await sharp(Buffer.from(svg)).png().toFile(pngPath);
const meta = await sharp(pngPath).metadata();
console.log(`fixture: ${meta.width}x${meta.height}, ${controls.length} controls, ${(fs.statSync(pngPath).size / 1024).toFixed(0)} KiB`);

const data = fs.readFileSync(pngPath).toString("base64");
const signal = new AbortController().signal;
const results = [];
const started = Date.now();

for (const control of controls) {
  const t0 = Date.now();
  let found = null;
  let error = null;
  try {
    found = await locateControl({ data, mimeType: "image/png", width: meta.width, height: meta.height }, control.label, { signal });
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const ms = Date.now() - t0;
  const distance = found ? Math.hypot(found.x - control.x, found.y - control.y) : null;
  // A hit must land inside the control's own box, not merely near its centre.
  const inside = found
    ? Math.abs(found.x - control.x) <= control.w / 2 && Math.abs(found.y - control.y) <= control.h / 2
    : false;
  results.push({ label: control.label, kind: control.kind, w: control.w, h: control.h, found, distance, inside, ms, error });
  const mark = inside ? "HIT " : found ? "MISS" : "FAIL";
  console.log(`  ${mark} ${control.label.padEnd(38)} ${String(control.kind).padEnd(18)}` +
    (found ? ` → (${found.x},${found.y}) want (${control.x},${control.y}) ${Math.round(distance)}px` : ` ${error ?? "no target"}`) + `  ${ms}ms`);
}

const byKind = {};
for (const r of results) {
  byKind[r.kind] ??= { total: 0, hit: 0 };
  byKind[r.kind].total++;
  if (r.inside) byKind[r.kind].hit++;
}
const hits = results.filter((r) => r.inside).length;
const located = results.filter((r) => r.found).length;
const distances = results.filter((r) => r.distance !== null).map((r) => r.distance);
const mean = distances.length ? distances.reduce((a, b) => a + b, 0) / distances.length : 0;
const median = distances.length ? [...distances].sort((a, b) => a - b)[Math.floor(distances.length / 2)] : 0;

console.log(`\n=== results over ${results.length} controls ===`);
console.log(`inside the real control box : ${hits}/${results.length} (${(100 * hits / results.length).toFixed(1)}%)`);
console.log(`produced any point          : ${located}/${results.length}`);
console.log(`mean centre error           : ${mean.toFixed(1)}px`);
console.log(`median centre error         : ${median.toFixed(1)}px`);
console.log(`total time                  : ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log("\nby control kind:");
for (const [kind, v] of Object.entries(byKind)) console.log(`  ${kind.padEnd(20)} ${v.hit}/${v.total}`);

const report = path.join(os.tmpdir(), "priya-grounding-bench.json");
fs.writeFileSync(report, JSON.stringify({ at: new Date().toISOString(), hits, located, total: results.length, mean, median, byKind, results }, null, 2));
// The replay step needs the intended geometry, not just what the model returned.
fs.writeFileSync(path.join(os.tmpdir(), "priya-bench-controls.json"), JSON.stringify(controls, null, 2));
console.log(`\nreport: ${report}`);
