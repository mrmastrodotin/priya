/**
 * Optional cloud reasoning escalation.
 *
 * Priya's brain stays local Gemma. This module exists for one narrow case the
 * owner explicitly asked for: when a task is genuinely beyond the local model,
 * the owner may escalate that single exchange to a hosted reasoning model.
 *
 * Rules that keep this honest (see .docs/06-principles.md, amendment 3):
 *  - OFF by default. Enabled only with CLOUD_ESCALATION_ENABLED=true.
 *  - Never automatic. A call happens only when the owner names it
 *    ("ask the cloud", "escalate this") for that one exchange.
 *  - No silent fallback. If cloud fails, the answer says so; it never quietly
 *    retries locally and pretends the escalation happened.
 *  - The API key is read from the environment at call time and never written
 *    to SQLite, logs, or error messages. A missing key is a plain refusal.
 *  - The owner is told exactly what leaves the laptop: the composed prompt.
 *    Memory facts, documents and screenshots are NOT included by default; the
 *    caller passes only the text of the current request.
 *  - One endpoint, https only, no redirect chasing to another host.
 */
import { config } from "./config.js";

export interface EscalationRequest {
  /** The owner's actual request, already trimmed of private context. */
  prompt: string;
  /** Optional system guidance the caller wants applied. */
  system?: string;
  signal?: AbortSignal;
}

export interface EscalationResult {
  ok: boolean;
  text: string;
  model?: string;
  /** Set when the call did not happen. Always surfaced to the owner, never hidden. */
  reason?: string;
}

const MAX_PROMPT = 12_000;
const TIMEOUT_MS = 120_000;

/** Phrases that mean "escalate this one exchange". Deliberately narrow. */
const TRIGGER = [
  "ask the cloud",
  "use the cloud",
  "escalate this",
  "cloud reason",
  "think harder with the cloud",
];

export function wantsEscalation(text: string): boolean {
  const lower = text.toLowerCase();
  return TRIGGER.some((phrase) => lower.includes(phrase));
}

/** Remove the trigger phrase so the cloud model receives the actual question. */
export function stripEscalationTrigger(text: string): string {
  let out = text;
  for (const phrase of TRIGGER) {
    const index = out.toLowerCase().indexOf(phrase);
    if (index >= 0) out = `${out.slice(0, index)}${out.slice(index + phrase.length)}`;
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

export function escalationStatus(): { configured: boolean; enabled: boolean; model: string; endpointHost: string | null } {
  const endpoint = config.cloudEscalationUrl;
  let host: string | null = null;
  try { host = endpoint ? new URL(endpoint).hostname : null; } catch { host = null; }
  return { configured: Boolean(endpoint && config.cloudEscalationKey), enabled: config.cloudEscalationEnabled, model: config.cloudEscalationModel, endpointHost: host };
}

/**
 * Escalate one exchange. Returns ok:false with a stated reason on any failure —
 * never a fabricated answer.
 */
export async function escalateToCloud(request: EscalationRequest): Promise<EscalationResult> {
  if (!config.cloudEscalationEnabled) {
    return { ok: false, text: "", reason: "Cloud escalation is disabled (CLOUD_ESCALATION_ENABLED is not true)." };
  }
  const endpoint = config.cloudEscalationUrl;
  const key = config.cloudEscalationKey;
  if (!endpoint || !key) {
    return { ok: false, text: "", reason: "Cloud escalation is enabled but CLOUD_ESCALATION_URL or CLOUD_ESCALATION_KEY is missing." };
  }
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch {
    return { ok: false, text: "", reason: "CLOUD_ESCALATION_URL is not a valid URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, text: "", reason: "Cloud escalation requires an https endpoint." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, text: "", reason: "Put credentials in CLOUD_ESCALATION_KEY, not in the URL." };
  }
  const prompt = request.prompt.trim();
  if (!prompt) return { ok: false, text: "", reason: "Nothing to escalate: the request was empty." };
  if (prompt.length > MAX_PROMPT) return { ok: false, text: "", reason: `Request is too long to escalate (${prompt.length} > ${MAX_PROMPT} characters).` };

  const controller = new AbortController();
  const relay = () => controller.abort();
  request.signal?.addEventListener("abort", relay, { once: true });
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(parsed.toString(), {
      method: "POST",
      redirect: "error", // a redirect could move the key to another host
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: config.cloudEscalationModel,
        messages: [
          ...(request.system ? [{ role: "system", content: request.system }] : []),
          { role: "user", content: prompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      // Never echo the key or the raw body back to the owner.
      return { ok: false, text: "", reason: `Cloud service returned HTTP ${response.status}.`, model: config.cloudEscalationModel };
    }
    const payload = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      return { ok: false, text: "", reason: "Cloud service returned no usable text.", model: config.cloudEscalationModel };
    }
    return { ok: true, text: content.trim().slice(0, 40_000), model: config.cloudEscalationModel };
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    const reason = name === "AbortError" ? "Cloud escalation timed out or was cancelled." : "Cloud escalation failed to reach the service.";
    return { ok: false, text: "", reason, model: config.cloudEscalationModel };
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", relay);
  }
}
