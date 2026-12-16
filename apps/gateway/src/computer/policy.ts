import type { OperationKind } from "./ledger.js";

/**
 * Approval policy decided from trusted tool metadata, never from model arguments.
 *
 * The model may not opt itself out of approval, and it may not force approval on
 * a read-only observation either: reading the screen is not a mutation. Whatever
 * a model puts in `confirmBeforeAction` is stripped here and has no effect.
 */
export interface PolicyOptions {
  /** Desktop input and file writes still require the owner's explicit approval. */
  requireConfirmationForRisky: boolean;
}

const OBSERVE_TOOLS = new Set([
  "mcp.computer.computer",
  "locateOnScreen",
  "uiInspect",
  "search_memory",
  "listDirectory",
  "searchFiles",
  "readFileContent",
]);
const OBSERVE_ACTIONS = new Set(["get_screenshot", "get_cursor_position"]);
const DESTRUCTIVE_TOOLS = new Set([
  "writeOrEditFile", "patchFile", "copyOrMoveFile", "runPowerShell", "terminal_exec",
  "sendEmail", "notifyMeOnWhatsApp", "send_whatsapp", "sendWhatsAppFile",
]);
/** Launching an app is a real side effect but does not change user data. */
const MUTATE_TOOLS = new Set(["openApplication", "uiAction", "revealInExplorer"]);

/** Classify an operation from trusted metadata: tool name plus a known action set. */
export function classifyOperation(tool: string, args: Record<string, unknown> = {}): OperationKind {
  if (tool.startsWith("mcp.computer.")) {
    const action = typeof args.action === "string" ? args.action : "";
    return OBSERVE_ACTIONS.has(action) ? "observe" : "mutate";
  }
  if (tool === "windowControl") {
    return args.action === "list_windows" ? "observe" : "mutate";
  }
  if (DESTRUCTIVE_TOOLS.has(tool)) return "destructive";
  if (MUTATE_TOOLS.has(tool)) return "mutate";
  if (OBSERVE_TOOLS.has(tool)) return "observe";
  // Unknown tools default to the strictest class rather than being assumed safe.
  return "destructive";
}

/** Read-only work never needs approval, whatever the model asked for. */
export function approvalRequired(kind: OperationKind, options: PolicyOptions): boolean {
  if (kind === "observe") return false;
  if (kind === "destructive") return true;
  return options.requireConfirmationForRisky;
}

/**
 * Remove the model's own confirmation preference. It can neither widen nor
 * narrow the runtime policy, so it is dropped before the request is validated.
 */
export function withoutModelConfirmation(args: Record<string, unknown>): Record<string, unknown> {
  if (!("confirmBeforeAction" in args)) return args;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key !== "confirmBeforeAction") copy[key] = value;
  }
  return copy;
}

/**
 * Detect an explicit owner constraint to work only through the GUI. When this is
 * set, shell and file-writing tools are refused so the constraint cannot be
 * bypassed by quietly switching to a script.
 */
const GUI_ONLY = /(only (?:by|through|via|using) (?:the )?gui|gui[- ]only|do not use (?:any )?(?:file|shell|terminal|powershell) tools?|without (?:using )?(?:any )?(?:file|shell|terminal) tools?)/i;

export function isGuiOnlyTask(text: string): boolean {
  return GUI_ONLY.test(text);
}

/** Tools that would bypass a GUI-only constraint. */
const BYPASS_TOOLS = new Set([
  "create_doc", "writeOrEditFile", "patchFile", "copyOrMoveFile",
  "runPowerShell", "terminal_exec", "openApplication",
]);

export interface BypassDecision { allowed: boolean; reason?: string }

/**
 * Enforce a GUI-only constraint. openApplication is allowed because it opens the
 * window the rest of the work happens in; it writes nothing.
 */
export function checkGuiOnly(tool: string, guiOnly: boolean): BypassDecision {
  if (!guiOnly) return { allowed: true };
  if (tool === "openApplication") return { allowed: true };
  if (BYPASS_TOOLS.has(tool)) {
    return { allowed: false, reason: "The owner asked for GUI-only control; file, shell and document tools are refused for this task." };
  }
  return { allowed: true };
}
