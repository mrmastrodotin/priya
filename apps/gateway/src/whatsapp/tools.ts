import type { ToolDef } from "../tools/registry.js";
import type { PreparedWhatsAppFile } from "./media.js";

export interface WhatsAppToolBridge {
  readonly connected: boolean;
  sendMessage(text: string): Promise<void>;
  prepareFile(args: { filePath: string; caption?: string }): Promise<PreparedWhatsAppFile>;
}
export async function notifyMeOnWhatsApp(text: string, bridge: WhatsAppToolBridge): Promise<string> {
  if (typeof text !== "string" || !text.trim() || text.length > 12_000) throw new Error("WhatsApp notification must contain 1–12000 characters");
  if (!bridge.connected) throw new Error("WhatsApp self-chat is not connected");
  await bridge.sendMessage(text);
  return "WhatsApp accepted the notification to the owner. Delivery is not confirmed.";
}
export function createWhatsAppTools(bridge?: WhatsAppToolBridge): ToolDef[] {
  const send = async (args: Record<string, unknown>) => {
    if (args.to !== undefined) throw new Error("Recipient overrides are not supported; only the configured owner is allowed");
    if (!bridge) throw new Error("WhatsApp bridge is disabled or unconfigured");
    return notifyMeOnWhatsApp(String(args.text ?? args.message ?? ""), bridge);
  };
  const tools: ToolDef[] = [{ name: "notifyMeOnWhatsApp", description: "Send a requested notification to the configured owner self-chat only.",
    argsSchema: '{"text":string}', run: send },
    { name: "send_whatsapp", description: "Compatibility alias for notifying the configured owner. No CallMeBot or recipient override.",
      argsSchema: '{"message":string}', run: send }];
  if (bridge) tools.push({ name: "sendWhatsAppFile", description: "Prepare disclosure of a bounded regular local file to the owner; credentials are forbidden.",
    argsSchema: '{"filePath":string,"caption":string(optional)}', run: async () => "Approval required. No file was sent.",
    prepare: async (args) => {
      if (typeof args.filePath !== "string" || (args.caption !== undefined && typeof args.caption !== "string")) throw new Error("Invalid WhatsApp file arguments");
      const action = await bridge.prepareFile({ filePath: args.filePath, caption: args.caption as string | undefined });
      return { ...action, approval: "whatsapp-risky" as const };
    } });
  return tools;
}
