import { randomUUID } from "node:crypto";
import { toolError, type PreparedToolAction, type ToolExecutionContext } from "./registry.js";

interface ApprovalCallbacks { onResult?: (result: string) => Promise<string>; onCancel?: () => void; context?: ToolExecutionContext }
interface Pending { id: string; tool: string; action: PreparedToolAction; expiresAt: number; callbacks: ApprovalCallbacks }

/**
 * Owner approval for desktop/file actions over the browser channel.
 *
 * Why this exists: the WhatsApp YES/NO lane requires a paired account. Without
 * one, every privileged action was impossible in the browser even though the
 * owner was sitting in front of it. This mirrors the WhatsApp lane's safety
 * rules exactly, just delivered over the open WebSocket:
 *
 *  - one pending action at a time, never replaced silently
 *  - a short expiry that releases the prepared action
 *  - consumed once, before the side effect, so a replayed confirm cannot rerun it
 *  - model text can never approve; only a message from this owner socket can
 *  - the result resumes the same task rather than starting a new one
 */
export function createBrowserApprovals(options: { send: (event: Record<string, unknown>) => void; ttlMs?: number; now?: () => number }) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 120_000;
  let pending: Pending | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const release = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const old = pending;
    pending = undefined;
    try { old?.action.release?.(); } catch { /* nothing to release */ }
  };
  const clear = (): void => {
    const old = pending;
    release();
    if (old) { try { old.callbacks.onCancel?.(); } catch { /* owner callback */ } }
  };
  const current = () => {
    if (pending && pending.expiresAt <= now()) {
      const expired = pending;
      release();
      options.send({ type: "approval_expired", id: expired.id, message: "Approval expired. Nothing was executed." });
      try { expired.callbacks.onCancel?.(); } catch { /* owner callback */ }
    }
    return pending ? { id: pending.id, tool: pending.tool, expiresAt: pending.expiresAt } : null;
  };

  return {
    clear,
    current,
    /** Present a prepared action and wait for this owner to approve or cancel it. */
    propose(tool: string, action: PreparedToolAction, callbacks: ApprovalCallbacks = {}): string {
      if (current()) { action.release?.(); return "ERROR: Another action is awaiting approval. Approve or cancel it first."; }
      if (action.preview.length > 28_000) { action.release?.(); return "ERROR: Approval preview is too long; prepare a smaller action."; }
      const id = randomUUID();
      const expiresAt = now() + ttlMs;
      pending = { id, tool, action, expiresAt, callbacks };
      // Full preview only in the owner's own browser panel; it is never sent to a model.
      options.send({ type: "approval", id, tool, preview: action.preview, expiresAt: new Date(expiresAt).toISOString(), ttlMs });
      timer = setTimeout(() => {
        if (pending?.id !== id) return;
        release();
        options.send({ type: "approval_expired", id, message: "Approval expired. Nothing was executed." });
        try { callbacks.onCancel?.(); } catch { /* owner callback */ }
      }, ttlMs);
      timer.unref?.();
      return "Awaiting your approval in this window. Nothing was changed yet.";
    },
    async confirm(id: unknown): Promise<string> {
      const offer = pending;
      if (typeof id !== "string" || !offer || offer.id !== id || offer.expiresAt <= now()) {
        if (offer && offer.expiresAt <= now()) release();
        return "ERROR: This approval expired, was cancelled, or does not match the pending action.";
      }
      // Consume before awaiting the side effect: a retried confirm cannot rerun it.
      pending = undefined;
      if (timer) clearTimeout(timer);
      timer = undefined;
      try {
        const result = await offer.action.execute(offer.callbacks.context);
        if (offer.callbacks.context?.signal.aborted) return "Action ended after its conversation was cancelled; it was not repeated.";
        return offer.callbacks.onResult ? await offer.callbacks.onResult(result) : result;
      } catch (error) {
        return toolError(error);
      } finally {
        try { offer.action.release?.(); } catch { /* already released */ }
      }
    },
    cancel(id: unknown): string {
      const offer = pending;
      if (typeof id !== "string" || !offer || offer.id !== id) return "No matching pending approval.";
      clear();
      return "Cancelled. The pending action was not executed.";
    },
  };
}
export type BrowserApprovals = ReturnType<typeof createBrowserApprovals>;
