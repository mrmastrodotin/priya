// locateOnScreen must be read-only, must refuse without a screenshot, and must
// return capture-pixel coordinates the computer provider can use unchanged.
import assert from "node:assert/strict";
import { clearTools, configureTools } from "../src/tools/registry.js";
import { createScreenLocateTool } from "../src/computer/locateTool.js";

configureTools({ timeoutMs: 5000 });
clearTools();
const tool = createScreenLocateTool();

// It is not an approval-gated tool: it only reads pixels from an existing capture.
assert.equal(tool.prepare, undefined, "no approval preparation: nothing is executed or changed");
assert.equal(tool.requiresConfirmation, undefined);

const signal = new AbortController().signal;

// 1. No screenshot yet -> explicit refusal, no model call.
assert.match(
  await tool.run({ label: "Settings button" }, { signal }),
  /No screenshot yet/,
);

// 2. Malformed labels are refused before any work.
const observation = { filePath: "fixture.png", data: "Zml4dHVyZQ==", mimeType: "image/png", width: 1920, height: 1080, seen: true };
assert.match(await tool.run({}, { signal, turn: { id: "t", computerSteps: 0, maxComputerSteps: 3, signal, observation } }), /label is required/);
assert.match(await tool.run({ label: "x".repeat(200) }, { signal, turn: { id: "t", computerSteps: 0, maxComputerSteps: 3, signal, observation } }), /too long/);

// 3. A non-PNG observation is refused.
const jpeg = { filePath: "f.jpg", data: "Zml4dHVyZQ==", mimeType: "image/jpeg", width: 100, height: 100, seen: true };
assert.match(await tool.run({ label: "OK" }, { signal, turn: { id: "t", computerSteps: 0, maxComputerSteps: 3, signal, observation: jpeg } }), /not a PNG/);

// 4. A real model call is not made here; the schema and refusals above prove the
//    guard rails. The coordinate conversion itself is covered by the owner's
//    formula assertion in agent-turn-test.ts.
console.log("PASS locateOnScreen: read-only, no approval, refuses without a screenshot or a valid single label (fixtures only)");
