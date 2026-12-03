import type { ToolTurn } from "../tools/registry.js";

/**
 * Capture identity for grounded coordinates.
 *
 * A screenshot is evidence with a lifetime. If the window moves, a popup
 * appears, the resolution changes, or a new capture is taken, coordinates
 * derived from the old image are no longer trustworthy. Every capture therefore
 * gets an id, every grounded target records it, and taking a new capture or
 * acting on the screen retires the old id.
 */
interface CaptureState { captureId?: string; capturedAt?: number; captureSeq?: number }
type TrackedTurn = ToolTurn & CaptureState;

/** Return the current capture's identity, assigning one on first use. */
export function ensureCaptureId(turn: ToolTurn): { captureId: string; capturedAt: number } {
  const tracked = turn as TrackedTurn;
  if (!tracked.captureId) {
    tracked.captureSeq = (tracked.captureSeq ?? 0) + 1;
    tracked.captureId = `${turn.id}:${tracked.captureSeq}`;
    tracked.capturedAt = Date.now();
  }
  return { captureId: tracked.captureId, capturedAt: tracked.capturedAt ?? Date.now() };
}

/** Retire the current capture. Called when the observation is replaced or the
 *  screen is acted on, so an older coordinate can never be reused. */
export function invalidateCapture(turn: ToolTurn): void {
  const tracked = turn as TrackedTurn;
  tracked.captureId = undefined;
  tracked.capturedAt = undefined;
}

/** True when a grounded target still belongs to the live capture. */
export function captureIsCurrent(turn: ToolTurn, captureId: string): boolean {
  const tracked = turn as TrackedTurn;
  return Boolean(tracked.captureId) && tracked.captureId === captureId;
}
