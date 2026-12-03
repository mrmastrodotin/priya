import fs from "node:fs";
import { registerAllTools } from "../src/tools/index.js";
import { createPromptBuilder } from "../src/conversation.js";
import { MemoryStore } from "../src/memory.js";
import { Session } from "../src/session.js";
import { root } from "../src/config.js";
const memory = new MemoryStore(":memory:");
const provider = registerAllTools({ memory, bridge: { connected: false, sendMessage: async () => {}, prepareFile: async () => { throw new Error("Fixture bridge disconnected"); } } });
const fetchOriginal = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Fixture offline embedding"); };
try {
  await provider.start();
  const prompts = Object.fromEntries(["persona", "teaching", "quiz"].map((name) => [name, fs.readFileSync(`${root}/prompts/${name}.md`, "utf8")])) as { persona: string; teaching: string; quiz: string };
  const builder = createPromptBuilder(memory, prompts, () => {});
  const messages = await builder(new Session(20), "What can you do?", { channel: "whatsapp" });
  console.log("PASS enabled registry prompt assembly:", messages.reduce((sum, message) => sum + message.content.length, 0), "characters");
} finally { globalThis.fetch = fetchOriginal; await provider.close(); memory.close(); }
