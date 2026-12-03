// Capture binding: coordinates grounded on one screenshot must not be reused
// after a newer capture, and our provenance token must never reach the provider.
import assert from "node:assert/strict";
import { ensureCaptureId, invalidateCapture, captureIsCurrent } from "../src/computer/capture.js";
import type { ToolTurn } from "../src/tools/registry.js";

const signal = new AbortController().signal;
const turn: ToolTurn = { id: "fixture", computerSteps: 0, maxComputerSteps: 12, signal };

// 1. A capture gets a stable id that does not change while it stays current.
const first = ensureCaptureId(turn);
assert.ok(first.captureId.length > 0, "capture has an id");
assert.equal(ensureCaptureId(turn).captureId, first.captureId, "the same capture keeps its id");
assert.equal(captureIsCurrent(turn, first.captureId), true);

// 2. Invalidating retires it, and it can never be current again.
invalidateCapture(turn);
assert.equal(captureIsCurrent(turn, first.captureId), false, "a retired capture is no longer current");

// 3. The next capture is a different id, so an old coordinate cannot match.
const second = ensureCaptureId(turn);
assert.notEqual(second.captureId, first.captureId, "each capture is distinct");
assert.equal(captureIsCurrent(turn, second.captureId), true);
assert.equal(captureIsCurrent(turn, first.captureId), false, "an older coordinate stays invalid");

// 4. A never-issued id is never current.
assert.equal(captureIsCurrent(turn, "fixture:999"), false);

console.log("PASS capture binding: ids are stable per capture, retired on a new one, and old ids never validate");
