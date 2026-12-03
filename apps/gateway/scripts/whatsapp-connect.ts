/** Explicit, local-only pairing entry point. Never import the gateway or launch
 * conversation inference here. QR codes must never enter an HTTP/browser UI.
 */
import { createWhatsAppBridge } from "../src/whatsapp/bridge.js";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("WhatsApp pairing requires an interactive local terminal. Start this CLI directly, not through the gateway or redirected output.");
  process.exitCode = 1;
} else {
  console.log("WhatsApp uses the unofficial Baileys client. Linking may violate WhatsApp terms or put the account at risk.");
  console.log("Stop the gateway before linking. If MY_WHATSAPP_JID is blank, this CLI will discover your authenticated self JID.");
  console.log("This command only links the account. Start the gateway separately to chat; no messages are inferred here.");
  const bridge = createWhatsAppBridge({ interactive: true, onTurn: async () => "", log: (message) => console.log(message) });
  let cancelled = false;
  const cancel = (): void => { cancelled = true; };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    await bridge.start();
    const deadline = Date.now() + 180_000;
    while (!cancelled && !bridge.connected && !bridge.error && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (bridge.connected) {
      console.log(`Linked account identity verified. Set MY_WHATSAPP_JID=${bridge.ownerJid} locally, then start the gateway with WHATSAPP_BRIDGE_ENABLED=true.`);
    } else if (!cancelled) {
      throw new Error(bridge.error ?? "Pairing timed out. Run this terminal command again when you are ready.");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "WhatsApp pairing failed.");
    process.exitCode = 1;
  } finally {
    await bridge.stop();
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
