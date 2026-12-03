import { toolError, type PreparedToolAction, type ToolExecutionContext } from "./registry.js";

interface ApprovalCallbacks { onResult?: (result: string) => Promise<string>; onCancel?: () => void; context?: ToolExecutionContext }
interface Pending { tool: string; action: PreparedToolAction; offeredAt: number; expiresAt: number; callbacks: ApprovalCallbacks; generation: number }
export function createSelfApprovals(bridge: { readonly connected: boolean; sendMessage(text: string): Promise<void> }, options: { ttlMs?: number; now?: () => number } = {}) {
  let pending: Pending | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const now = options.now ?? Date.now;
  const clear = () => {
    ++generation;
    if (timer) clearTimeout(timer); timer = undefined;
    const old = pending; pending = undefined;
    try { old?.action.release?.(); } catch {}
    try { old?.callbacks.onCancel?.(); } catch {}
  };
  const current = () => {
    if (pending && pending.expiresAt <= now()) clear();
    return pending ? { tool: pending.tool, expiresAt: pending.expiresAt } : null;
  };
  return { clear, current,
    async propose(tool: string, action: PreparedToolAction, callbacks: ApprovalCallbacks = {}): Promise<string> {
      if (!bridge.connected) { action.release?.(); return "ERROR: WhatsApp must be connected to approve this action. Nothing was changed."; }
      if (current()) { action.release?.(); return "ERROR: Another action is awaiting YES/NO. Confirm or cancel it first."; }
      if (action.preview.length > 28_000) { action.release?.(); return "ERROR: Approval preview is too long; prepare a smaller action."; }
      const token = generation;
      const offer: Pending = { tool, action, offeredAt: 0, expiresAt: Infinity, callbacks, generation: token };
      pending = offer;
      try {
        await bridge.sendMessage(`${action.preview}\n\nReply YES to execute this exact action, or NO to cancel. Expires after 120 seconds.`);
        if (!bridge.connected || token !== generation || pending !== offer) throw new Error("WhatsApp approval session changed");
        offer.offeredAt = now(); offer.expiresAt = now() + (options.ttlMs ?? 120_000);
        timer = setTimeout(() => {
          if (pending !== offer) return;
          clear();
          if (bridge.connected) void bridge.sendMessage("Approval expired. No pending action was executed.").catch(() => {});
        }, options.ttlMs ?? 120_000);
        timer.unref();
        return "Awaiting direct owner YES/NO on WhatsApp. Nothing was changed.";
      } catch (error) { clear(); return toolError(error); }
    },
    async confirm(receivedAt: number): Promise<string> {
      const offer = pending;
      if (!bridge.connected || !current() || !offer || !offer.offeredAt || receivedAt < offer.offeredAt) return "ERROR: No current action can be approved by this YES.";
      pending = undefined; if (timer) clearTimeout(timer); timer = undefined;
      try {
        const result = await offer.action.execute(offer.callbacks.context);
        if (offer.generation !== generation || offer.callbacks.context?.signal.aborted) return "Action ended after its conversation was cancelled; it was not repeated.";
        return offer.callbacks.onResult ? await offer.callbacks.onResult(result) : result;
      } catch (error) { return toolError(error); }
      finally { try { offer.action.release?.(); } catch {} }
    },
    deny(receivedAt: number): string {
      if (!current() || !pending || !pending.offeredAt || receivedAt < pending.offeredAt) return "No current action can be cancelled by this NO.";
      clear(); return "Cancelled. The pending action was not executed.";
    } };
}
export type SelfApprovals = ReturnType<typeof createSelfApprovals>;
