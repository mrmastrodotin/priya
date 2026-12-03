// Stitch → Priya dashboard: get the generated screen (try listing first; if
// empty, generate a fresh DESKTOP screen and capture the full output), then
// download HTML + screenshot into the project.
// Usage: node scripts/stitch-dashboard.mjs
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const cfg = JSON.parse(fs.readFileSync(process.env.APPDATA + "/../../.zcode/cli/config.json", "utf8"));
const stitch = cfg?.mcp?.servers?.stitch;
const client = new Client({ name: "priya-dev", version: "0.1.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(stitch.url), { requestInit: { headers: stitch.headers } }));
console.log("connected to stitch");

async function call(name, args) {
  console.log(`stitch: ${name}…`);
  const res = await client.callTool({ name, arguments: args });
  return (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

const projectId = "2533211634701098593";
const full = `projects/${projectId}`;

const prompt = [
  "A minimal dark dashboard for 'Priya', a local AI voice companion that runs on the owner's laptop.",
  "Layout, top to bottom:",
  "1. Header row: serif italic wordmark 'Priya.' on the left; on the right a mono status line reading 'BRAIN READY · VOICE READY'.",
  "2. Status strip: three small tiles — 'BRAIN ready', 'VOICE ready', 'CONNECTION online' — hairline borders, no color fills.",
  "3. Stat row: four quiet tiles with small-caps mono labels and large numbers: 'FACTS 6', 'DIARY EPISODES 4', 'RESEARCH NOTES 1', 'DOCUMENTS 1'.",
  "4. 'Recent diary' section: a list of three dated entries, serif text.",
  "5. 'Upcoming reminders' section: one row reading 'Check the exam paper — 2:23 am'.",
  "6. 'Active document' card: 'lesson-subnetting.md · 2 chunks' with two quiet buttons 'TEACH' and 'QUIZ ME'.",
  "Style: Swiss minimal, generous spacing, hairline 1px dividers #1C231F, background #0B0E0D, raised surfaces #101413, off-white text #E6ECE8, muted #7E8C85, one teal accent #63E6D2 used only for the status dot, focus underline and button hover. Serif italic for the wordmark, small-caps mono for labels, system sans for body. No gradients, no glow, no emoji, no rounded-corner card mosaic.",
].join(" ");

let screen = null;

// Attempt 1: list screens (full resource name)
const list1 = await call("list_screens", { projectId: full });
try {
  const j = JSON.parse(list1);
  const out = j.outputComponents?.find((o) => o.design)?.design ?? j.design ?? j;
  const list = out.screens ?? [];
  if (list.length) screen = list[list.length - 1];
  console.log(`list_screens(full): ${list.length} screen(s)`);
} catch { console.log("list_screens(full): unparseable"); }

// Attempt 2: generate fresh (DESKTOP — the casing Stitch accepts)
if (!screen) {
  const genRaw = await call("generate_screen_from_text", { projectId, prompt, deviceType: "DESKTOP" });
  fs.mkdirSync("D:/priya/scratch/stitch", { recursive: true });
  fs.writeFileSync("D:/priya/scratch/stitch/gen.json", genRaw);
  try {
    const j = JSON.parse(genRaw);
    const out = j.outputComponents?.find((o) => o.design)?.design ?? j.design ?? j;
    const list = out.screens ?? [];
    if (list.length) screen = list[list.length - 1];
    console.log(`generate: ${list.length} screen(s)`);
  } catch {
    console.log("generate output not JSON:", genRaw.slice(0, 300));
    process.exit(1);
  }
}

if (!screen || (!screen.htmlCode && !screen.screenshot)) {
  console.log("no usable screen — see scratch/stitch/gen.json");
  process.exit(1);
}
console.log("screen id:", screen.id ?? "(none)");

// download html
const htmlRaw = await call("download_file", { name: screen.htmlCode.name });
let html = htmlRaw;
const b64ish = /^[A-Za-z0-9+/=\r\n]+$/.test(htmlRaw.slice(0, 400)) && htmlRaw.length % 4 === 0;
if (b64ish && !htmlRaw.includes("<!DOCTYPE") && !htmlRaw.includes("<!doctype") && !htmlRaw.includes("<html")) {
  try {
    const decoded = Buffer.from(htmlRaw, "base64").toString("utf8");
    if (decoded.includes("<")) html = decoded;
  } catch { /* keep raw */ }
}
// The generated screen is a design reference, not the shipped page — the live
// dashboard is hand-built in web/dashboard.html. Write it beside it so a
// re-run can never clobber the real console.
fs.writeFileSync("D:/priya/web/dashboard.stitch.html", html);
console.log(`dashboard html saved: web/dashboard.stitch.html (${html.length} chars) — the live page is web/dashboard.html`);

// download screenshot
const shotRaw = await call("download_file", { name: screen.screenshot.name });
const shotPath = "D:/priya/scratch/dashboard-preview.png";
if (/^Error/i.test(shotRaw)) {
  console.log("screenshot download failed:", shotRaw.slice(0, 200));
} else {
  fs.writeFileSync(shotPath, Buffer.from(shotRaw, "base64"));
  console.log(`screenshot saved: ${shotPath} (${fs.statSync(shotPath).size} bytes)`);
}
console.log("done");
process.exit(0);
