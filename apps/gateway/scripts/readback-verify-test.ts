// A file write is verified by reading the same file back, not by looking at
// the screen, and an unrelated read proves nothing.
import assert from "node:assert/strict";
import { Ledger, completionVerdict } from "../src/computer/ledger.js";

const ledger = new Ledger();
const target = "C:\\Users\\Mastro\\Desktop\\priya-note.md";
const write = ledger.propose("writeOrEditFile", "destructive", JSON.stringify({ filePath: target, content: "hello" }));
ledger.transition(write.id, "AWAITING_APPROVAL");
ledger.transition(write.id, "AUTHORIZED");
ledger.transition(write.id, "EXECUTED");

// Before verification, success is withheld.
assert.equal(completionVerdict(ledger).ok, false, "an executed write is not verified yet");

// Reading a different file must not verify it.
assert.equal(ledger.verifyByReadback("C:\\other\\unrelated.txt", "read back"), 0, "an unrelated read proves nothing");
assert.equal(completionVerdict(ledger).ok, false);

// Reading the written file verifies it (case-insensitive on Windows).
assert.equal(ledger.verifyByReadback("c:\\users\\mastro\\desktop\\PRIYA-NOTE.MD", "read back"), 1);
const verdict = completionVerdict(ledger);
assert.equal(verdict.ok, true, "the write is now verified by readback");
assert.match(ledger.entriesSnapshot()[0].verifiedBy ?? "", /read back/);

// A cancelled write can never be verified into a success.
const cancelledLedger = new Ledger();
const cancelled = cancelledLedger.propose("writeOrEditFile", "destructive", JSON.stringify({ filePath: target }));
cancelledLedger.transition(cancelled.id, "CANCELLED");
assert.equal(cancelledLedger.verifyByReadback(target, "read back"), 0, "a cancelled write is not verifiable");
assert.equal(completionVerdict(cancelledLedger).ok, false);

console.log("PASS readback verification: a write is proven by reading the same file, unrelated or cancelled writes are not");
