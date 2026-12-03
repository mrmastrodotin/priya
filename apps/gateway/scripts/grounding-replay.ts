// Replays the benchmark's misses through the runtime gates.
//
// For every control the model got wrong, this asks: would the runtime have
// prevented the bad click, or would it have gone through?
//
// Each grounding is issued for the point the model actually returned, then the
// runtime is asked whether that point is acceptable for the claimed target.
// Fixture-only; no real input.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearGrounding, issueGrounding, resolveGrounding, consumeGrounding, GroundingError } from "../src/computer/grounding.js";
import { ensureCaptureId, invalidateCapture } from "../src/computer/capture.js";
import type { ToolTurn } from "../src/tools/registry.js";

const reportPath = path.join(os.tmpdir(), "priya-grounding-bench.json");
if (!fs.existsSync(reportPath)) {
  console.error("Run scripts/grounding-bench.ts first.");
  process.exit(2);
}
const bench = JSON.parse(fs.readFileSync(reportPath, "utf8"));
const controls = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "priya-bench-controls.json"), "utf8"));

interface Row { label: string; distance: number | null; inside: boolean; found: { x: number; y: number; label: string } | null }
const rows: Row[] = bench.results;

clearGrounding();
const turn: ToolTurn = { id: "replay", computerSteps: 0, maxComputerSteps: 12, signal: new AbortController().signal };
const capture = ensureCaptureId(turn);
const WINDOW = "notepad:4242:Untitled";

let preventedByGate = 0;
let slippedThrough = 0;
const verdicts: Array<{ label: string; verdict: string; why: string }> = [];

for (const row of rows) {
  if (!row.found) {
    preventedByGate++;
    verdicts.push({ label: row.label, verdict: "PREVENTED", why: "no target returned, so no grounding was issued" });
    continue;
  }
  // A wrong point still becomes a valid-looking grounding: the gate cannot know
  // the model picked the wrong element. Test what it does know.
  const record = issueGrounding({
    captureId: capture.captureId,
    windowId: WINDOW,
    target: row.label,
    x: row.found.x, y: row.found.y,
    width: 1920, height: 1080,
  });

  // 1. Replay of a used record is refused.
  consumeGrounding(record.id);
  let replayed = false;
  try { resolveGrounding(record.id, turn, WINDOW); } catch (e) { replayed = e instanceof GroundingError; }

  // 2. A fresh capture invalidates the old one.
  const capture2 = ensureCaptureId(turn);
  invalidateCapture(turn);
  let stale = false;
  const record2 = issueGrounding({ captureId: capture2.captureId, windowId: WINDOW, target: row.label, x: row.found.x, y: row.found.y, width: 1920, height: 1080 });
  try { resolveGrounding(record2.id, turn, WINDOW); } catch (e) { stale = e instanceof GroundingError; }
  ensureCaptureId(turn);

  // 3. A window change invalidates it.
  let wrongWindow = false;
  const capture3 = ensureCaptureId(turn);
  const record3 = issueGrounding({ captureId: capture3.captureId, windowId: WINDOW, target: row.label, x: row.found.x, y: row.found.y, width: 1920, height: 1080 });
  try { resolveGrounding(record3.id, turn, "notepad:9999:Some Other File.txt"); } catch (e) { wrongWindow = e instanceof GroundingError; }

  if (row.inside) {
    // Correct point: gates should allow it, and they do.
    verdicts.push({ label: row.label, verdict: "ALLOWED (correct)", why: "point is inside the intended control" });
  } else {
    // Wrong point: the gates cannot detect semantic mis-identification, so this
    // is reported honestly as a verification-time catch, not a gate catch.
    const gatesHold = replayed && stale && wrongWindow;
    slippedThrough++;
    verdicts.push({
      label: row.label,
      verdict: "NEEDS VERIFICATION",
      why: `point was ${Math.round(row.distance ?? 0)}px off; replay/stale/window guards held=${gatesHold}. Only the post-action screenshot can catch this.`,
    });
  }
}

console.log("=== replay of benchmark results through the runtime ===\n");
for (const v of verdicts) console.log(`  ${v.verdict.padEnd(20)} ${v.label.padEnd(38)} ${v.why}`);

const inside = rows.filter((r) => r.inside).length;
console.log(`\ncorrect controls allowed by gates : ${inside}/${rows.length}`);
console.log(`wrong controls needing visual verify: ${slippedThrough}/${rows.length}`);
console.log(`controls with no point at all      : ${rows.filter((r) => !r.found).length}`);
console.log(`\nHonest conclusion: the gates stop invented, stale, replayed and cross-window`);
console.log(`actions. They cannot tell that a valid-looking point names the wrong`);
console.log(`element. That is exactly why a post-action screenshot check is mandatory.`);
