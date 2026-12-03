import { randomUUID } from "node:crypto";
import type { PreparedToolAction } from "./tools/registry.js";

export interface ActionPreview { id: string; tool: string; preview: string; expiresAt: string }
interface Pending { public: ActionPreview; action: PreparedToolAction; expires: number }

/** This instance belongs to one owner conversation. Models never receive approvals. */
export class ActionConfirmations {
  private pending: Pending | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private now: () => number = Date.now, private ttlMs = 5 * 60_000, private selfApproval = false) {}
  propose(tool: string, action: PreparedToolAction): ActionPreview {
    if (action.approval === "whatsapp-self" && !this.selfApproval) { action.release?.(); throw new Error("Self-modification requires direct WhatsApp YES"); }
    this.clear();
    const expires = this.now() + this.ttlMs;
    const preview = { id: randomUUID(), tool, preview: action.preview, expiresAt: new Date(expires).toISOString() };
    this.pending = { public: preview, action, expires };
    this.timer = setTimeout(() => this.clear(), this.ttlMs);
    this.timer.unref();
    return preview;
  }
  current(): ActionPreview | null {
    if (this.pending && this.pending.expires <= this.now()) this.clear();
    return this.pending ? { ...this.pending.public } : null;
  }
  async confirm(id: unknown): Promise<string> {
    const pending = this.pending;
    if (typeof id !== "string" || !pending || id !== pending.public.id || pending.expires <= this.now()) {
      if (pending && pending.expires <= this.now()) this.clear();
      throw new Error("This send preview expired, was cancelled, or belongs to another conversation");
    }
    // Consume before awaiting an external side effect. Retried confirmation cannot resend.
    this.pending = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try { return await pending.action.execute(); }
    finally { pending.action.release?.(); }
  }
  cancel(id: unknown): void {
    if (typeof id !== "string" || !this.pending || this.pending.public.id !== id) throw new Error("No matching pending send preview");
    this.clear();
  }
  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending?.action.release?.(); this.pending = null;
  }
}
