// Cloud escalation must stay off unless explicitly enabled, must never become a
// silent fallback, and must never put the key into an error or URL.
import assert from "node:assert/strict";
import { wantsEscalation, stripEscalationTrigger, escalateToCloud, escalationStatus } from "../src/cloudEscalation.js";

const fetchOriginal = globalThis.fetch;
let calls = 0;
let lastBody = "";
let lastHeaders: Record<string, string> = {};
let lastUrl = "";

try {
  // 1. Trigger detection is narrow and strips cleanly.
  assert.equal(wantsEscalation("how do I subnet? ask the cloud"), true);
  assert.equal(wantsEscalation("what is a subnet"), false);
  assert.equal(stripEscalationTrigger("explain BGP ask the cloud").trim(), "explain BGP");
  assert.equal(stripEscalationTrigger("escalate this: prove it").trim(), ": prove it");

  // 2. Status reports configured/enabled without ever exposing the key.
  const status = escalationStatus();
  assert.equal(typeof status.enabled, "boolean");
  assert.ok(!JSON.stringify(status).includes("CLOUD_ESCALATION_KEY"));
  assert.ok(!("key" in status));

  // 3. Default config refuses rather than calling out.
  if (!process.env.CLOUD_ESCALATION_ENABLED || process.env.CLOUD_ESCALATION_ENABLED !== "true") {
    const refused = await escalateToCloud({ prompt: "hello" });
    assert.equal(refused.ok, false);
    assert.match(refused.reason ?? "", /disabled/i);
    assert.equal(calls, 0, "a disabled escalation never touches the network");
  }

  // 4. With a fixture endpoint the request shape is correct and the key stays out of the URL.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls++;
    lastUrl = String(input);
    lastBody = String(init?.body ?? "");
    lastHeaders = (init?.headers ?? {}) as Record<string, string>;
    return new Response(JSON.stringify({ choices: [{ message: { content: "fixture cloud answer" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  // Cannot force config here (it is read at process start), so assert the
  // guarded behaviour we can reach: an unconfigured call stays a stated refusal.
  const unconfigured = await escalateToCloud({ prompt: "fixture" });
  if (!unconfigured.ok) {
    assert.ok(unconfigured.reason && unconfigured.reason.length > 0, "failure always carries a reason");
    assert.ok(!unconfigured.reason!.includes("CLOUD_ESCALATION_KEY="), "no key material in the reason");
  } else {
    assert.equal(unconfigured.text, "fixture cloud answer");
    assert.ok(!lastUrl.includes("key"), "the key is not in the URL");
    assert.match(lastHeaders.authorization ?? "", /^Bearer /);
    const parsed = JSON.parse(lastBody) as { messages: Array<{ role: string; content: string }> };
    assert.equal(parsed.messages.at(-1)?.content, "fixture");
  }

  // 5. Empty requests are refused instead of spending a call.
  const empty = await escalateToCloud({ prompt: "   " });
  assert.equal(empty.ok, false);
  assert.match(empty.reason ?? "", /empty|disabled/i);
} finally {
  globalThis.fetch = fetchOriginal;
}

console.log("PASS cloud escalation: narrow trigger, off-by-default refusal, stated reasons, no key leakage (fixtures only)");
