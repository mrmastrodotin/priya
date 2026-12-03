import path from "node:path";
import { config, dataRoot, root } from "../config.js";
import type { MemoryStore } from "../memory.js";
import { createMemoryTools } from "../memory/tools.js";
import { createFilesTools } from "../files/tools.js";
import { createTerminalTools } from "../terminal/tools.js";
import { createSystemTools } from "../system/terminal.js";
import { createComputerMcp } from "../computer/mcpClient.js";
import { createScreenLocateTool } from "../computer/locateTool.js";
import { createUiAutomationTools } from "../computer/uiTools.js";
import { createWindowProbe } from "../computer/window.js";
import { runSubprocess } from "../runtime/subprocess.js";
import { createWhatsAppTools } from "../whatsapp/tools.js";
import { createGmailTools } from "../gmail/tools.js";
import { configureTools, registerTool, type ToolDef } from "./registry.js";
export * from "./registry.js";

export interface ToolFeatures {
  memory: boolean; files: boolean; terminal: boolean; computer: boolean; whatsapp: boolean; gmail: boolean;
}
export function toolFeatures(): ToolFeatures {
  return { memory: config.memoryToolsEnabled, files: config.filesEnabled, terminal: config.terminalEnabled,
    computer: config.computerUseEnabled, whatsapp: config.whatsappEnabled, gmail: config.gmailEnabled };
}
export function registerToolModules(modules: Partial<Record<keyof ToolFeatures, () => ToolDef[]>>, features: ToolFeatures): void {
  for (const family of Object.keys(features) as Array<keyof ToolFeatures>) {
    if (features[family]) for (const tool of modules[family]?.() ?? []) registerTool(tool);
  }
}
export function registerAllTools(deps: { memory: MemoryStore; bridge?: Parameters<typeof createWhatsAppTools>[0] }) {
  configureTools({ timeoutMs: config.toolTimeoutMs });
  const allowedRoots = config.allowedRootPaths.includes("*") ? "*" as const : config.allowedRootPaths;
  const deniedPaths = [config.whatsappAuthDir, config.gmailTokenPath, config.gmailCredentialsPath];
  const computer = createComputerMcp({ cwd: path.resolve(root, "apps/gateway"), deps: { artifactRoot: config.computerArtifactsDir },
    registerTool, requireConfirmation: config.requireConfirmationForRisky });
  // Desktop tools that need the active-window identity share one probe, so the
  // window a control is grounded in is resolved by the runtime, not the model.
  const probe = createWindowProbe({ runner: runSubprocess, cwd: root });
  if (config.computerUseEnabled) {
    registerTool(createScreenLocateTool(probe));
    // Accessibility-tree ("DOM level") control: act on named elements instead
    // of guessing pixels.
    for (const tool of createUiAutomationTools({ runner: runSubprocess, cwd: root, probe })) registerTool(tool);
  }
  registerToolModules({
    memory: () => createMemoryTools(deps.memory),
    files: () => createFilesTools({ exportsDir: path.resolve(dataRoot, "exports"), codebaseRoot: root,
      backupDir: config.fileBackupsDir, allowedRoots, deniedPaths }),
    terminal: () => [...createTerminalTools({ enabled: true, cwd: root, timeoutMs: config.terminalTimeoutMs }),
      ...createSystemTools({ cwd: root, requireConfirmation: config.requireConfirmationForRisky, allowedRoots: config.allowedRootPaths, deniedPaths })],
    computer: () => [],
    whatsapp: () => createWhatsAppTools(config.whatsappBridgeEnabled ? deps.bridge : undefined),
    gmail: createGmailTools,
  }, toolFeatures());
  return computer;
}

/** Legacy callers can register the two original native families without a store. */
export function registerNativeTools(): void {
  registerToolModules({ files: () => createFilesTools({ exportsDir: path.resolve(dataRoot, "exports"), codebaseRoot: root }).filter((tool) => tool.name === "create_doc"),
    whatsapp: () => createWhatsAppTools() }, { memory: false, files: config.filesEnabled, terminal: false, computer: false, whatsapp: config.whatsappEnabled, gmail: false });
}
