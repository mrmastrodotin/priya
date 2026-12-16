import path from "node:path";
import { POWERSHELL_EXECUTABLE } from "../system/terminal.js";
import { sanitizedEnvironment, validatedExecutable, validatedCwd, type SubprocessRunner } from "../runtime/subprocess.js";

/**
 * Window identity and document safety.
 *
 * A task is bound to the application and document it started in. If the active
 * window changes, or the target holds an existing document with unsaved changes,
 * pending input must not land there. That is exactly how an agent can silently
 * damage unrelated work, so it is checked at runtime.
 */
export interface WindowIdentity {
  hwnd: string;
  pid: number;
  title: string;
  processName: string;
  /** True when the window title carries the unsaved-changes marker. */
  dirty: boolean;
}

export type WindowProbe = () => Promise<WindowIdentity | null>;

/**
 * A window's stable id. The document name is part of it, so switching to a
 * different document inside the same application produces a different id and
 * invalidates earlier grounding.
 */
export function deriveWindowId(identity: WindowIdentity): string {
  const documentName = identity.title.replace(/^\*+/, "").trim();
  return `${identity.processName.toLowerCase()}:${identity.hwnd}:${documentName}`.slice(0, 200);
}

export function sameWindow(a: WindowIdentity | null, b: WindowIdentity | null): boolean {
  if (!a || !b) return a === b;
  return deriveWindowId(a) === deriveWindowId(b);
}

export interface DocumentSafety { safe: boolean; reason?: string }

/**
 * Decide whether it is safe to type into this window.
 *
 * A blank new document is fine. An existing document — especially one with
 * unsaved changes — must not be modified by an autonomous action, because the
 * agent cannot know whether that content is the owner's work.
 */
export function assessDocumentSafety(identity: WindowIdentity | null, options: { allowExistingDocument?: boolean } = {}): DocumentSafety {
  if (!identity) return { safe: false, reason: "the active window could not be identified" };
  const documentName = identity.title.replace(/^\*+/, "").trim();
  if (identity.dirty) {
    return { safe: false, reason: `the window "${documentName}" has unsaved changes; refusing to modify it` };
  }
  if (!documentName) return { safe: false, reason: "the active window has no title to verify" };
  if (options.allowExistingDocument) return { safe: true };
  // Only a brand-new, untitled editor is assumed safe. Anything with a real
  // document name could be the owner's existing work, so it is refused.
  const untitled = /^(untitled|untitled\s*[-–]\s*.+|new file|new document|novo documento)$/i;
  const withoutApp = documentName.replace(/\s*[-–]\s*[^-–]+$/, "").trim();
  if (untitled.test(documentName) || untitled.test(withoutApp)) return { safe: true };
  return { safe: false, reason: `"${documentName}" looks like an existing document; refusing to type into it without explicit authorization` };
}

/** Resolve the helper script once, without accepting caller-supplied paths. */
const HELPER = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "scripts", "ui-automation.ps1");

/**
 * Probe the active window through UI Automation. Errors are swallowed into a
 * null identity so callers fail closed rather than guessing.
 */
export function createWindowProbe(options: { runner: SubprocessRunner; cwd: string; timeoutMs?: number }): WindowProbe {
  return async (): Promise<WindowIdentity | null> => {
    try {
      const cwd = await validatedCwd(options.cwd);
      const executable = await validatedExecutable(POWERSHELL_EXECUTABLE);
      const script = path.resolve(cwd, HELPER);
      const result = await options.runner({
        executable,
        args: Object.freeze(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script]),
        cwd,
        env: sanitizedEnvironment(),
        stdin: JSON.stringify({ op: "activeWindow" }),
        timeoutMs: options.timeoutMs ?? 15_000,
        maxOutputBytes: 64 * 1024,
      });
      if (result.exitCode !== 0) return null;
      const parsed = JSON.parse(result.stdout.trim() || "{}") as { ok?: boolean; hwnd?: string; pid?: number; title?: string; processName?: string; dirty?: boolean };
      if (!parsed.ok || !parsed.hwnd || typeof parsed.pid !== "number") return null;
      return {
        hwnd: String(parsed.hwnd),
        pid: parsed.pid,
        title: String(parsed.title ?? ""),
        processName: String(parsed.processName ?? "unknown"),
        dirty: Boolean(parsed.dirty),
      };
    } catch {
      return null;
    }
  };
}
