import { randomUUID } from "node:crypto";

/**
 * Authoritative execution ledger.
 *
 * Model output is a proposal, never evidence. Only a real tool result moves an
 * entry to EXECUTED, and only a fresh post-action observation moves it to
 * VERIFIED. Whether a task may report success is decided here, from the ledger,
 * never from the model's prose.
 *
 * The legal transitions are enforced: a cancelled or denied entry can never
 * become executed, and an entry cannot be verified before it executed.
 */
export type EntryState =
  | "PROPOSED"
  | "AWAITING_APPROVAL"
  | "AUTHORIZED"
  | "EXECUTED"
  | "VERIFIED"
  | "FAILED"
  | "CANCELLED";

export type OperationKind = "observe" | "mutate" | "destructive";

export interface LedgerEntry {
  id: string;
  tool: string;
  kind: OperationKind;
  state: EntryState;
  detail: string;
  proposedAt: number;
  updatedAt: number;
  /** Set when a verification observation confirmed the intended postcondition. */
  verifiedBy?: string;
}

const TRANSITIONS: Record<EntryState, ReadonlyArray<EntryState>> = {
  PROPOSED: ["AWAITING_APPROVAL", "AUTHORIZED", "EXECUTED", "FAILED", "CANCELLED"],
  AWAITING_APPROVAL: ["AUTHORIZED", "FAILED", "CANCELLED"],
  AUTHORIZED: ["EXECUTED", "FAILED", "CANCELLED"],
  EXECUTED: ["VERIFIED", "FAILED"],
  VERIFIED: [],
  FAILED: [],
  CANCELLED: [],
};

export class Ledger {
  private readonly entries = new Map<string, LedgerEntry>();
  /** The action an entry belongs to, so a retry can be recognised as the same
   *  action even when later notes change the free-text detail. */
  private readonly actionKeys = new Map<string, string>();

  /** Record a proposal. Rejection here means the runtime never even prepared it. */
  propose(tool: string, kind: OperationKind, detail = ""): LedgerEntry {
    const now = Date.now();
    const entry: LedgerEntry = {
      id: `x-${randomUUID()}`,
      tool,
      kind,
      state: "PROPOSED",
      detail: detail.slice(0, 400),
      proposedAt: now,
      updatedAt: now,
    };
    this.entries.set(entry.id, entry);
    this.actionKeys.set(entry.id, `${tool}|${detail}`);
    return { ...entry };
  }

  /** Move an entry to a new state, refusing illegal transitions. */
  transition(id: string, next: EntryState, note?: string): LedgerEntry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error("Unknown ledger entry");
    if (!TRANSITIONS[entry.state].includes(next)) {
      throw new Error(`Illegal execution transition ${entry.state} -> ${next} for ${entry.tool}`);
    }
    entry.state = next;
    entry.updatedAt = Date.now();
    if (note) entry.detail = note.slice(0, 400);
    if (next === "VERIFIED" && note) entry.verifiedBy = note.slice(0, 200);
    return { ...entry };
  }

  /** Latest entry for a tool that is still waiting for the owner. */
  awaitingApproval(): LedgerEntry | undefined {
    return [...this.entries.values()].reverse().find((entry) => entry.state === "AWAITING_APPROVAL");
  }

  /** Latest entry for a tool that executed but has not been verified. */
  unverifiedMutations(): LedgerEntry[] {
    return [...this.entries.values()].filter((entry) => entry.kind !== "observe" && (entry.state === "EXECUTED" || entry.state === "AUTHORIZED"));
  }

  /**
   * Mark pending writes of one path as verified by a read-back of that same path.
   *
   * A file change is proven by reading the file, not by looking at the screen.
   * Only an entry that recorded this exact path and has already executed can be
   * verified this way; an unrelated read proves nothing.
   */
  verifyByReadback(filePath: string, note: string): number {
    if (!filePath) return 0;
    let verified = 0;
    for (const entry of this.entries.values()) {
      if (entry.state !== "EXECUTED") continue;
      if (!/^(writeOrEditFile|patchFile|copyOrMoveFile|create_doc)$/.test(entry.tool)) continue;
      let recorded = "";
      try { recorded = String((JSON.parse(entry.detail) as { filePath?: unknown }).filePath ?? ""); } catch { recorded = ""; }
      if (!recorded) continue;
      if (recorded.toLowerCase() !== filePath.toLowerCase()) continue;
      entry.state = "VERIFIED";
      entry.updatedAt = Date.now();
      entry.verifiedBy = note.slice(0, 200);
      verified++;
    }
    return verified;
  }

  entriesSnapshot(): LedgerEntry[] {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  /** Proposal-time action identities, keyed by entry id (for retry grouping). */
  actionKeysSnapshot(): Map<string, string> {
    return new Map(this.actionKeys);
  }

  counts(): Record<EntryState, number> {
    const out: Record<EntryState, number> = {
      PROPOSED: 0, AWAITING_APPROVAL: 0, AUTHORIZED: 0, EXECUTED: 0, VERIFIED: 0, FAILED: 0, CANCELLED: 0,
    };
    for (const entry of this.entries.values()) out[entry.state]++;
    return out;
  }
}

export interface CompletionVerdict {
  /** True only when the ledger supports a success claim. */
  ok: boolean;
  reason?: string;
}

/**
 * Decide whether the task may be reported as done.
 *
 * Rules:
 *  - a mutating action that was only authorized never counts as done
 *  - a failed or cancelled mutation blocks a success claim
 *  - if anything mutated, at least one post-action verification must exist
 *  - a task that mutated nothing (pure answer) is allowed to complete
 */
export function completionVerdict(ledger: Ledger): CompletionVerdict {
  const entries = ledger.entriesSnapshot();
  const mutations = entries.filter((entry) => entry.kind !== "observe");
  if (!mutations.length) return { ok: true };

  // A retried action is judged by its final attempt: a failure that was
  // superseded by a later success is recovery, not a failure. The action key is
  // fixed at proposal time, so a later note on the entry cannot split a retry.
  const keys = ledger.actionKeysSnapshot();
  const latest = new Map<string, LedgerEntry>();
  for (const entry of mutations) latest.set(keys.get(entry.id) ?? `${entry.tool}|${entry.detail}`, entry);
  const effective = [...latest.values()];

  const cancelled = effective.filter((entry) => entry.state === "CANCELLED");
  const failed = effective.filter((entry) => entry.state === "FAILED");
  const authorizedOnly = effective.filter((entry) => entry.state === "AUTHORIZED");
  const unverified = effective.filter((entry) => entry.state === "EXECUTED");
  const verified = effective.filter((entry) => entry.state === "VERIFIED");

  if (cancelled.length) return { ok: false, reason: "an action was cancelled or denied" };
  if (failed.length) return { ok: false, reason: "an action failed" };
  if (authorizedOnly.length) return { ok: false, reason: "an action was authorized but never executed" };
  if (unverified.length) return { ok: false, reason: "an executed action has no post-action verification" };
  if (!verified.length) return { ok: false, reason: "nothing was verified after the change" };
  return { ok: true };
}

/** Honest text used instead of letting the model claim success. */
export function withheldCompletion(verdict: CompletionVerdict): string {
  return `I stopped without claiming success: ${verdict.reason ?? "there is no verified evidence that it worked"}. Nothing further was executed.`;
}
