// Builds a synthetic "application window" PNG with controls at known pixel
// centres, plus a JSON of those centres, so GUI grounding can be measured.
// Nothing is captured from the real screen and no input is performed.
// Uses sharp (already a dependency) to rasterize an SVG fixture.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

const width = 1280;
const height = 720;

const buttons = [
  { x: width - 110, y: 28 },
  { x: width - 66, y: 28 },
  { x: width - 30, y: 28 },
];
const search = { x: 480, y: 100 };
const action = { x: 1060, y: 100 };
const settings = { x: 130, y: 660 };

const rows = Array.from({ length: 6 }, (_, index) => {
  const top = 150 + index * 84;
  return `<rect x="300" y="${top}" width="940" height="70" fill="#ffffff"/>
    <text x="320" y="${top + 30}" font-family="sans-serif" font-size="15" fill="#1f2430">Note ${index + 1}: subnetting revision</text>
    <text x="320" y="${top + 54}" font-family="sans-serif" font-size="13" fill="#9aa2b1">updated 2026-12-04</text>`;
}).join("\n");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <rect width="${width}" height="${height}" fill="#e8eaee"/>
  <rect width="${width}" height="56" fill="#1f2430"/>
  <text x="24" y="36" font-family="sans-serif" font-size="20" font-weight="600" fill="#ffffff">Notes — Priya Fixture</text>
  ${buttons.map((b) => `<rect x="${b.x - 17}" y="${b.y - 14}" width="34" height="28" fill="#3a4254"/>`).join("\n")}
  <rect x="0" y="56" width="260" height="${height - 56}" fill="#ffffff"/>
  <text x="28" y="110" font-family="sans-serif" font-size="16" fill="#4b5563">All Notes</text>
  <text x="28" y="154" font-family="sans-serif" font-size="16" fill="#4b5563">Favourites</text>
  <text x="28" y="198" font-family="sans-serif" font-size="16" fill="#4b5563">Trash</text>
  <rect x="${search.x - 190}" y="${search.y - 22}" width="380" height="44" fill="#ffffff" stroke="#c7ccd6" stroke-width="2"/>
  <text x="${search.x - 174}" y="${search.y + 6}" font-family="sans-serif" font-size="16" fill="#9aa2b1">Search notes</text>
  <rect x="${action.x - 95}" y="${action.y - 24}" width="190" height="48" fill="#0f766e"/>
  <text x="${action.x - 36}" y="${action.y + 6}" font-family="sans-serif" font-size="16" font-weight="600" fill="#ffffff">New Note</text>
  <rect x="${settings.x - 95}" y="${settings.y - 22}" width="190" height="44" fill="#e2e5ea"/>
  <text x="${settings.x - 30}" y="${settings.y + 6}" font-family="sans-serif" font-size="16" fill="#1f2430">Settings</text>
  ${rows}
</svg>`;

const png = path.join(os.tmpdir(), "priya-grounding-fixture.png");
const meta = path.join(os.tmpdir(), "priya-grounding-fixture.json");
await sharp(Buffer.from(svg)).png().toFile(png);
fs.writeFileSync(meta, JSON.stringify({
  width, height,
  targets: [
    { label: "Settings button", x: settings.x, y: settings.y },
    { label: "Search notes field", x: search.x, y: search.y },
    { label: "New Note button", x: action.x, y: action.y },
  ],
}, null, 2));
console.log(`wrote ${png} (${width}x${height}) and ${meta}`);
