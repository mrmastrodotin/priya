import { randomUUID } from "node:crypto";
import type { ToolTurn } from "../tools/registry.js";
import { captureIsCurrent } from "./capture.js";

/**
 * Runtime-issued grounding records.
 *
 * A planner is never trusted with raw pixels. It names a control; the vision
 * model locates it; the runtime issues this record and is the only thing that
 * can turn it into a click. A model-supplied coordinate with no record, a
 * record from an older capture, a record from another window, an expired
 * record and a replayed record are all refused.
 *
 * Records are single-use: consuming one makes it unusable again, so a retried
 * action cannot silently click twice.
 */
export interface GroundingRecord {
  id: string;
  captureId: string;
  windowId: string;
  target: string;
  x: number;
  y: number;
  width: number;
  height: number;
  coordinateSpace: "capturePixels";
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

export type GroundingRejection =
  | "unknown" | "expired" | "consumed" | "stale-capture" | "wrong-window" | "out-of-bounds";

export class GroundingError extends Error {
  constructor(public readonly reason: GroundingRejection, message: string) {
    super(message);
    this.name = "GroundingError";
  }
}

const MAX_RECORDS = 64;
/** A grounded point is only usable briefly: the screen can change any moment. */
export const GROUNDING_TTL_MS = 120_000;

const records = new Map<string, GroundingRecord>();

export interface IssueInput {
  captureId: string;
  windowId: string;
  target: string;
  x: number;
  y: number;
  width: number;
  height: number;
  now?: number;
  ttlMs?: number;
}

/** Issue a record for one located control. Called only by the locate tool. */
export function issueGrounding(input: IssueInput): GroundingRecord {
  if (!input.captureId) throw new Error("A grounding record needs a capture id");
  if (!input.windowId) throw new Error("A grounding record needs a window identity");
  const target = input.target.trim();
  if (!target || target.length > 200) throw new Error("Grounding target must be a bounded nonempty label");
  if (!Number.isSafeInteger(input.x) || !Number.isSafeInteger(input.y)) throw new Error("Grounding coordinates must be integers");
  if (!Number.isSafeInteger(input.width) || !Number.isSafeInteger(input.height) || input.width < 1 || input.height < 1) throw new Error("Grounding needs positive integer image dimensions");
  if (input.x < 0 || input.y < 0 || input.x >= input.width || input.y >= input.height) throw new Error("Grounded point is outside the capture");

  const now = input.now ?? Date.now();
  const record: GroundingRecord = {
    id: `g-${randomUUID()}`,
    captureId: input.captureId,
    windowId: input.windowId,
    target,
    x: input.x,
    y: input.y,
    width: input.width,
    height: input.height,
    coordinateSpace: "capturePixels",
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? GROUNDING_TTL_MS),
    consumed: false,
  };
  // Bounded memory: drop the oldest entries once the cap is reached.
  if (records.size >= MAX_RECORDS) {
    const oldest = [...records.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, records.size - MAX_RECORDS + 1);
    for (const item of oldest) records.delete(item.id);
  }
  records.set(record.id, record);
  return { ...record };
}

/**
 * Look up a record and prove it is still usable for this turn and window.
 * Throws a GroundingError with a machine-readable reason otherwise.
 */
export function resolveGrounding(id: unknown, turn: ToolTurn, currentWindowId?: string, now = Date.now()): GroundingRecord {
  if (typeof id !== "string" || !id) throw new GroundingError("unknown", "A GUI input needs a groundingId issued by locateOnScreen; raw coordinates are not accepted.");
  const record = records.get(id);
  if (!record) throw new GroundingError("unknown", "That groundingId was never issued by this agent. Locate the control again.");
  if (record.consumed) throw new GroundingError("consumed", "That grounding was already used for one action. Locate the control again.");
  if (record.expiresAt <= now) throw new GroundingError("expired", "That grounding expired. Take a fresh screenshot and locate the control again.");
  if (!captureIsCurrent(turn, record.captureId)) {
    throw new GroundingError("stale-capture", "That grounding belongs to an older screenshot. Take a fresh screenshot and locate the control again.");
  }
  if (currentWindowId !== undefined && currentWindowId !== record.windowId) {
    throw new GroundingError("wrong-window", "The active window changed since that control was located. Ground the control again in the current window.");
  }
  return { ...record };
}

/** Mark a record used. Called immediately before the action executes. */
export function consumeGrounding(id: string): void {
  const record = records.get(id);
  if (record) record.consumed = true;
}

/** Retire every record grounded on a capture that is no longer current. */
export function invalidateGroundingForCapture(captureId: string): number {
  let removed = 0;
  for (const [id, record] of records) {
    if (record.captureId === captureId) { records.delete(id); removed++; }
  }
  return removed;
}

/** Retire records tied to a window identity (window closed or replaced). */
export function invalidateGroundingForWindow(windowId: string): number {
  let removed = 0;
  for (const [id, record] of records) {
    if (record.windowId === windowId) { records.delete(id); removed++; }
  }
  return removed;
}

/** Test and shutdown helper. */
export function clearGrounding(): void { records.clear(); }
export function groundingCount(): number { return records.size; }
