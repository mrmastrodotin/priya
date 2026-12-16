// Runtime-enforced GUI reliability gates.
//
// These tests cover the failures seen in the first live run: invented
// coordinates, invented grounding ids, stale captures, double scaling,
// approval bypass, false completion and unrelated-document modification.
// Everything runs on fixtures; no real desktop input is performed.
import assert from "node:assert/strict";
import { clearGrounding, consumeGrounding, groundingCount, issueGrounding, resolveGrounding, GroundingError } from "../src/computer/grounding.js";
import { Ledger, completionVerdict } from "../src/computer/ledger.js";
import { approvalRequired, checkGuiOnly, classifyOperation, isGuiOnlyTask, withoutModelConfirmation } from "../src/computer/policy.js";
import { ensureCaptureId, invalidateCapture } from "../src/computer/capture.js";
import { assessDocumentSafety, deriveWindowId, sameWindow } from "../src/computer/window.js";
import { coordinateSpaceFor, toPixels } from "../src/agent/vision.js";
import type { ToolTurn } from "../src/tools/registry.js";

let passed = 0;
function test(name: string, body: () => void) {
  body();
  passed++;
  console.log(`PASS ${name}`);
}

const turn: ToolTurn = { id: "gate-turn", computerSteps: 0, maxComputerSteps: 12, signal: new AbortController().signal };
const windowA = { hwnd: "111", pid: 4, title: "Untitled - Notepad", processName: "notepad", dirty: false };

function expectReject(id: unknown, wantReason: string, currentWindowId?: string) {
  try {
    resolveGrounding(id, turn, currentWindowId);
  } catch (error) {
    assert.ok(error instanceof GroundingError, "rejection must be a GroundingError");
    assert.equal(error.reason, wantReason, `expected ${wantReason}, got ${error.reason}`);
    return;
  }
  assert.fail(`expected ${wantReason} but the grounding resolved`);
}

try {
  // 1. Fabricated coordinates never become a grounding record.
  test("fabricated coordinate is rejected without a grounding id", () => {
    assert.equal(groundingCount(), 0);
    expectReject([300, 300], "unknown");
    expectReject(undefined, "unknown");
    expectReject("g-made-up", "unknown");
  });

  // 2. A fabricated grounding id is rejected even when well formed.
  test("fabricated grounding id is rejected", () => {
    expectReject("g-00000000-0000-4000-8000-000000000000", "unknown");
  });

  // 3. A real record resolves, and is bound to its capture and window.
  test("issued grounding resolves only for its own capture and window", () => {
    clearGrounding();
    const capture = ensureCaptureId(turn);
    const record = issueGrounding({ captureId: capture.captureId, windowId: deriveWindowId(windowA), target: "Save button", x: 120, y: 80, width: 1280, height: 720 });
    assert.equal(record.coordinateSpace, "capturePixels");
    assert.equal(resolveGrounding(record.id, turn, deriveWindowId(windowA)).x, 120);
    // A different active window invalidates it.
    try { resolveGrounding(record.id, turn, "other-window"); assert.fail("wrong window accepted"); }
    catch (error) { assert.equal((error as GroundingError).reason, "wrong-window"); }
  });

  // 4. A stale capture invalidates the record.
  test("stale screenshot invalidates a pending grounding", () => {
    clearGrounding();
    const capture = ensureCaptureId(turn);
    const record = issueGrounding({ captureId: capture.captureId, windowId: deriveWindowId(windowA), target: "OK", x: 10, y: 10, width: 100, height: 100 });
    invalidateCapture(turn); // a new screenshot was taken
    try { resolveGrounding(record.id, turn); assert.fail("stale grounding accepted"); }
    catch (error) { assert.equal((error as GroundingError).reason, "stale-capture"); }
  });

  // 5. Expiry, replay and out-of-bounds are refused.
  test("expired, replayed and out-of-bounds groundings are refused", () => {
    clearGrounding();
    const capture = ensureCaptureId(turn);
    const expired = issueGrounding({ captureId: capture.captureId, windowId: deriveWindowId(windowA), target: "X", x: 1, y: 1, width: 100, height: 100, now: 0, ttlMs: 10 });
    try { resolveGrounding(expired.id, turn, undefined, 5_000); assert.fail("expired accepted"); }
    catch (error) { assert.equal((error as GroundingError).reason, "expired"); }

    const replay = issueGrounding({ captureId: capture.captureId, windowId: deriveWindowId(windowA), target: "Y", x: 2, y: 2, width: 100, height: 100 });
    consumeGrounding(replay.id);
    try { resolveGrounding(replay.id, turn); assert.fail("replayed grounding accepted"); }
    catch (error) { assert.equal((error as GroundingError).reason, "consumed"); }

    assert.throws(() => issueGrounding({ captureId: capture.captureId, windowId: deriveWindowId(windowA), target: "Z", x: 500, y: 10, width: 100, height: 100 }), /outside the capture/);
  });

  // 6. Double scaling cannot happen: the pipeline converts once.
  test("double scaling is prevented", () => {
    assert.equal(coordinateSpaceFor("hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M"), "normalized1000");
    // One conversion from the model's grid to capture pixels.
    assert.deepEqual(toPixels({ x: 750, y: 300 }, "normalized1000", 1920, 1080), { x: 1440, y: 324 });
    // A pixel-space report is not converted again.
    assert.deepEqual(toPixels({ x: 1440, y: 324 }, "pixels", 1920, 1080), { x: 1440, y: 324 });
    // Applying the grid conversion twice would move the point; assert it does not.
    const once = toPixels({ x: 750, y: 300 }, "normalized1000", 1920, 1080);
    assert.notDeepEqual(toPixels(once, "normalized1000", 1920, 1080), once);
  });

  // 7. Approval policy is decided from metadata, not model arguments.
  test("read-only observations never prompt, mutations always do", () => {
    assert.equal(classifyOperation("mcp.computer.computer", { action: "get_screenshot" }), "observe");
    assert.equal(classifyOperation("mcp.computer.computer", { action: "left_click" }), "mutate");
    assert.equal(classifyOperation("uiInspect", {}), "observe");
    assert.equal(classifyOperation("windowControl", { action: "list_windows" }), "observe");
    assert.equal(classifyOperation("windowControl", { action: "minimize_all" }), "mutate");
    assert.equal(classifyOperation("writeOrEditFile", {}), "destructive");
    assert.equal(classifyOperation("totally-unknown-tool", {}), "destructive");

    assert.equal(approvalRequired("observe", { requireConfirmationForRisky: true }), false);
    assert.equal(approvalRequired("mutate", { requireConfirmationForRisky: true }), true);
    assert.equal(approvalRequired("destructive", { requireConfirmationForRisky: false }), true);

    // The model's own flag is stripped, so it can neither widen nor narrow policy.
    assert.deepEqual(withoutModelConfirmation({ action: "left_click", confirmBeforeAction: false }), { action: "left_click" });
    assert.deepEqual(withoutModelConfirmation({ action: "get_screenshot", confirmBeforeAction: true }), { action: "get_screenshot" });
  });

  // 8. A GUI-only request cannot be satisfied via file or shell tools.
  test("GUI-only constraint blocks file and shell bypasses", () => {
    assert.equal(isGuiOnlyTask("Do this ONLY by controlling the GUI. Do NOT use any file tool."), true);
    assert.equal(isGuiOnlyTask("save this as a file"), false);
    assert.equal(checkGuiOnly("writeOrEditFile", true).allowed, false);
    assert.equal(checkGuiOnly("runPowerShell", true).allowed, false);
    assert.equal(checkGuiOnly("create_doc", true).allowed, false);
    assert.equal(checkGuiOnly("openApplication", true).allowed, true, "opening the window is the point");
    assert.equal(checkGuiOnly("writeOrEditFile", false).allowed, true);
  });

  // 9. The state machine forbids illegal transitions.
  test("authoritative ledger refuses illegal state transitions", () => {
    const ledger = new Ledger();
    const entry = ledger.propose("writeOrEditFile", "destructive");
    ledger.transition(entry.id, "AWAITING_APPROVAL");
    ledger.transition(entry.id, "CANCELLED");
    assert.throws(() => ledger.transition(entry.id, "EXECUTED"), /Illegal execution transition/);
    assert.throws(() => ledger.transition(entry.id, "VERIFIED"), /Illegal execution transition/);
  });

  // 10. Completion without verification is refused.
  test("completion is rejected without executed and verified evidence", () => {
    const none = new Ledger();
    assert.equal(completionVerdict(none).ok, true, "a pure answer mutates nothing");

    const authorisedOnly = new Ledger();
    const a = authorisedOnly.propose("writeOrEditFile", "destructive");
    authorisedOnly.transition(a.id, "AWAITING_APPROVAL");
    authorisedOnly.transition(a.id, "AUTHORIZED");
    assert.equal(completionVerdict(authorisedOnly).ok, false, "authorized is not executed");

    const executedOnly = new Ledger();
    const b = executedOnly.propose("writeOrEditFile", "destructive");
    executedOnly.transition(b.id, "EXECUTED");
    assert.equal(completionVerdict(executedOnly).ok, false, "executed is not verified");

    const verified = new Ledger();
    const c = verified.propose("writeOrEditFile", "destructive");
    verified.transition(c.id, "EXECUTED");
    verified.transition(c.id, "VERIFIED", "read back the file");
    assert.equal(completionVerdict(verified).ok, true);

    const cancelled = new Ledger();
    const d = cancelled.propose("runPowerShell", "destructive");
    cancelled.transition(d.id, "CANCELLED");
    assert.equal(completionVerdict(cancelled).ok, false, "cancelled blocks success");

    const failedEntry = new Ledger();
    const e = failedEntry.propose("runPowerShell", "destructive");
    failedEntry.transition(e.id, "FAILED");
    assert.equal(completionVerdict(failedEntry).ok, false, "failure blocks success");
  });

  // 11. Unrelated and unsaved documents are protected.
  test("existing and unsaved documents are refused", () => {
    assert.equal(assessDocumentSafety(windowA).safe, true, "a blank untitled editor is safe");
    const dirty = { ...windowA, title: "*task-2159.log - Notepad", dirty: true };
    assert.equal(assessDocumentSafety(dirty).safe, false, "unsaved changes are refused");
    const existing = { ...windowA, title: "notes.txt - Notepad" };
    assert.equal(assessDocumentSafety(existing).safe, false, "an existing document is refused");
    assert.equal(assessDocumentSafety(existing, { allowExistingDocument: true }).safe, true, "explicit authorization can allow it");
    assert.equal(assessDocumentSafety(null).safe, false, "an unknown window is refused");
  });

  // 12. Window identity changes invalidate pending work.
  test("window identity changes are detected", () => {
    const other = { ...windowA, title: "Untitled - WordPad", processName: "wordpad" };
    assert.equal(sameWindow(windowA, windowA), true);
    assert.equal(sameWindow(windowA, other), false);
    const renamed = { ...windowA, title: "other.txt - Notepad" };
    assert.notEqual(deriveWindowId(windowA), deriveWindowId(renamed), "a different document is a different window id");
  });

  console.log(`PASS runtime GUI gates: ${passed} suites; fabricated input, stale captures, approval bypass, false completion and document damage are blocked (fixtures only)`);
} finally {
  clearGrounding();
}
