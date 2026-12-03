// Probes ledger dedupe: a failed attempt followed by a successful retry of the
// same action must count as recovered, not as a failure.
import assert from "node:assert/strict";
import { Ledger, completionVerdict } from "../src/computer/ledger.js";

const ledger = new Ledger();
const detail = '{"command":"npm run build"}';

const first = ledger.propose("runPowerShell", "destructive", detail);
ledger.transition(first.id, "AWAITING_APPROVAL");
ledger.transition(first.id, "AUTHORIZED");
ledger.transition(first.id, "FAILED", "exit code 1");

const second = ledger.propose("runPowerShell", "destructive", detail);
ledger.transition(second.id, "AWAITING_APPROVAL");
ledger.transition(second.id, "AUTHORIZED");
ledger.transition(second.id, "EXECUTED");
ledger.transition(second.id, "VERIFIED", "authoritative result");

console.log("entries:", JSON.stringify(ledger.entriesSnapshot().map((e) => ({ t: e.tool, s: e.state, d: e.detail, at: e.proposedAt })), null, 1));
const verdict = completionVerdict(ledger);
console.log("verdict:", verdict);
assert.equal(verdict.ok, true, "a recovered retry must allow completion");
console.log("PASS ledger dedupe: failure superseded by a verified retry is recovery");
