import path from "node:path";
import { sanitizedEnvironment, validatedCwd, validatedExecutable, type SubprocessRunner } from "../runtime/subprocess.js";
import { POWERSHELL_EXECUTABLE } from "../system/terminal.js";
import type { ToolDef } from "../tools/registry.js";
import { assessDocumentSafety, deriveWindowId, type WindowIdentity, type WindowProbe } from "./window.js";

/**
 * DOM-level (accessibility tree) UI control.
 *
 * Pixel clicking guesses. This path addresses controls by name or automation id
 * through Windows UI Automation, which is what a "DOM level" interaction means on
 * the desktop: identify the element, ask it to act, read back its state.
 *
 * Every mutation goes through the same runtime policy as everything else:
 *  - the active window is identified first and must be safe to modify
 *  - a repeating/dirty document is refused without explicit authorization
 *  - input operations require approval, decided by trusted metadata
 *  - the result is the real automation response, never a narration
 */
const HELPER = "ui-automation.ps1";
const OBSERVE_OPS = new Set(["activeWindow", "find", "list"]);
const INPUT_OPS = new Set(["invoke", "focus", "setValue"]);
const WINDOW_MUTATE_OPS = new Set([
  "minimize_all",
  "minimize_window",
  "maximize_window",
  "restore_window",
  "focus_window",
  "close_window",
]);

export interface UiToolDeps {
  runner: SubprocessRunner;
  cwd: string;
  probe: WindowProbe;
  timeoutMs?: number;
  /** Test-only: bypasses the real window probe. */
  allowExistingDocument?: boolean;
}

interface HelperResponse {
  ok?: boolean;
  error?: string;
  name?: string;
  automationId?: string;
  controlType?: string;
  enabled?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  hwnd?: string;
  pid?: number;
  title?: string;
  processName?: string;
  dirty?: boolean;
  action?: string;
  method?: string;
  windowTitle?: string;
  controls?: Array<{ name?: string; automationId?: string; controlType?: string; enabled?: boolean }>;
  windows?: Array<{ hwnd?: string; pid?: number; title?: string; processName?: string; minimized?: boolean }>;
}

export function createUiAutomationTools(deps: UiToolDeps): ToolDef[] {
  async function call(op: string, extra: Record<string, unknown> = {}, signal?: AbortSignal): Promise<HelperResponse> {
    const cwd = await validatedCwd(deps.cwd);
    const executable = await validatedExecutable(POWERSHELL_EXECUTABLE);
    const script = path.join(cwd, "scripts", HELPER);
    const result = await deps.runner({
      executable,
      args: Object.freeze(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script]),
      cwd,
      env: sanitizedEnvironment(),
      stdin: JSON.stringify({ op, ...extra }),
      signal,
      timeoutMs: deps.timeoutMs ?? 20_000,
      maxOutputBytes: 64 * 1024,
      maxStdinBytes: 64 * 1024,
    });
    if (result.exitCode !== 0) throw new Error("UI Automation helper failed");
    const parsed = JSON.parse(result.stdout.trim() || "{}") as HelperResponse;
    if (!parsed.ok) throw new Error(parsed.error || "UI Automation call failed");
    return parsed;
  }

  const nameArgs = (args: Record<string, unknown>) => {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    const automationId = typeof args.automationId === "string" ? args.automationId.trim() : "";
    if (!name && !automationId) throw new Error("Provide a control name or automationId");
    if (name.length > 200 || automationId.length > 200) throw new Error("Control selector is too long");
    return { name, automationId };
  };

  return [
    {
      name: "uiInspect",
      description: "Read-only: identify the active window (activeWindow), list its visible interactive controls (list), or find one named control in it (find). Performs no input.",
      argsSchema: '{"op": "activeWindow"|"list"|"find", "name": string(optional), "automationId": string(optional)}',
      timeoutMs: 25_000,
      run: async (args, context) => {
        const op = typeof args.op === "string" ? args.op : "activeWindow";
        if (!OBSERVE_OPS.has(op)) return "ERROR: uiInspect only supports op activeWindow, list, or find.";
        if (op === "find") nameArgs(args);
        try {
          const response = await call(op, op === "find" ? nameArgs(args) : {}, context?.signal);
          if (op === "activeWindow") {
            const identity: WindowIdentity = {
              hwnd: String(response.hwnd ?? ""),
              pid: Number(response.pid ?? 0),
              title: String(response.title ?? ""),
              processName: String(response.processName ?? "unknown"),
              dirty: Boolean(response.dirty),
            };
            const safety = assessDocumentSafety(identity, { allowExistingDocument: deps.allowExistingDocument });
            return JSON.stringify({
              windowId: deriveWindowId(identity),
              title: identity.title,
              processName: identity.processName,
              dirty: identity.dirty,
              safeToModify: safety.safe,
              note: safety.safe ? "This window can be acted on." : safety.reason,
            });
          }
          if (op === "list") {
            return JSON.stringify({
              windowTitle: response.windowTitle ?? "",
              controls: response.controls ?? [],
            });
          }
          return JSON.stringify({
            name: response.name, automationId: response.automationId, controlType: response.controlType,
            enabled: response.enabled, bounds: { x: response.x, y: response.y, width: response.width, height: response.height },
          });
        } catch (error) {
          return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
    },
    {
      name: "uiAction",
      description: "Act on ONE named control through Windows UI Automation (no pixel coordinates). invoke clicks/selects it, focus moves focus, setValue writes a value. Requires approval.",
      argsSchema: '{"op": "invoke"|"focus"|"setValue", "name": string(optional), "automationId": string(optional), "value": string(setValue only)}',
      timeoutMs: 25_000,
      requiresConfirmation: (args) => {
        const op = typeof args.op === "string" ? args.op : "";
        // Trusted metadata decides; an unknown op is treated as mutating.
        return !OBSERVE_OPS.has(op);
      },
      run: async () => "Approval required: prepare and confirm this exact UI action before execution.",
      prepare: async (args, context) => {
        const op = typeof args.op === "string" ? args.op : "";
        if (!INPUT_OPS.has(op)) throw new Error("uiAction supports op invoke, focus or setValue");
        const selector = nameArgs(args);
        if (op === "setValue") {
          if (typeof args.value !== "string") throw new Error("setValue needs a string value");
          if (args.value.length > 20_000) throw new Error("Value is too long");
        }
        // Document safety is checked at prepare time so the preview states it.
        const identity = await deps.probe();
        const safety = assessDocumentSafety(identity, { allowExistingDocument: deps.allowExistingDocument });
        if (!safety.safe) throw new Error(`Refusing UI input: ${safety.reason}`);
        const windowId = identity ? deriveWindowId(identity) : "";
        const preview = [
          `UI Automation action: ${op}`,
          `Target control: ${selector.name || selector.automationId}`,
          identity ? `Window: "${identity.title}" (${identity.processName})` : "Window: unknown",
          op === "setValue" ? `Value length: ${String(args.value).length} characters` : "",
          "No pixel coordinates are involved. Exact control selector and operation only.",
        ].filter(Boolean).join("\n");

        let consumed = false;
        return {
          preview,
          approval: "whatsapp-risky" as const,
          release: () => { consumed = true; },
          execute: async (execution) => {
            if (consumed) throw new Error("UI action approval already consumed or cancelled");
            consumed = true;
            const signal = execution?.signal ?? context?.signal;
            // Re-check the window right before acting: it may have changed.
            const current = await deps.probe();
            if (deriveWindowId(current ?? { hwnd: "", pid: 0, title: "", processName: "", dirty: false }) !== windowId) {
              throw new Error("The active window changed after this action was approved; it was not executed");
            }
            const recheck = assessDocumentSafety(current, { allowExistingDocument: deps.allowExistingDocument });
            if (!recheck.safe) throw new Error(`Refusing UI input: ${recheck.reason}`);
            const response = await call(op, { ...selector, ...(op === "setValue" ? { value: args.value } : {}) }, signal);
            return JSON.stringify({ executed: true, op, method: response.method, control: response.name, windowId });
          },
        };
      },
    },
    {
      name: "windowControl",
      description: "List visible Windows desktop windows (read-only list_windows), or minimize all windows (minimize_all), or minimize/maximize/restore/focus/close one window by title or active foreground window (requires approval).",
      argsSchema: '{"action": "list_windows"|"minimize_all"|"minimize_window"|"maximize_window"|"restore_window"|"focus_window"|"close_window", "title": string(optional)}',
      timeoutMs: 25_000,
      requiresConfirmation: (args) => {
        const action = typeof args.action === "string" ? args.action : "";
        return action !== "list_windows";
      },
      run: async (args, context) => {
        const action = typeof args.action === "string" ? args.action : "";
        if (action !== "list_windows") {
          return "Approval required: prepare and confirm this exact window action before execution.";
        }
        try {
          const response = await call("list_windows", {}, context?.signal);
          return JSON.stringify({ windows: response.windows ?? [] });
        } catch (error) {
          return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
      prepare: async (args, context) => {
        const action = typeof args.action === "string" ? args.action : "";
        if (!WINDOW_MUTATE_OPS.has(action)) {
          throw new Error("windowControl prepare supports minimize_all, minimize_window, maximize_window, restore_window, focus_window, or close_window");
        }
        const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
        if (rawTitle.length > 200) throw new Error("Window title selector is too long");
        const targetDesc = action === "minimize_all"
          ? "All open windows"
          : rawTitle
            ? `Window matching "${rawTitle}"`
            : "Active foreground window";
        const preview = [
          `Window control action: ${action}`,
          `Target: ${targetDesc}`,
        ].join("\n");

        let consumed = false;
        return {
          preview,
          approval: "whatsapp-risky" as const,
          release: () => { consumed = true; },
          execute: async (execution) => {
            if (consumed) throw new Error("Window action approval already consumed or cancelled");
            consumed = true;
            const signal = execution?.signal ?? context?.signal;
            const extra = action !== "minimize_all" && rawTitle ? { title: rawTitle } : {};
            const response = await call(action, extra, signal);
            return JSON.stringify({
              executed: true,
              action: response.action ?? action,
              ...(response.title ? { title: response.title } : {}),
              ...(response.hwnd ? { hwnd: response.hwnd } : {}),
            });
          },
        };
      },
    },
  ];
}
