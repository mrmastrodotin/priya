// Deep combo test: print FULL result payload per combination.
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const cfg = JSON.parse(fs.readFileSync(process.env.APPDATA + "/../../.zcode/cli/config.json", "utf8"));
const stitch = cfg?.mcp?.servers?.stitch;
const client = new Client({ name: "priya-dev", version: "0.1.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(stitch.url), { requestInit: { headers: stitch.headers } }));

const bare = "2533211634701098593";
const full = "projects/2533211634701098593";
const prompt = "A minimal dark dashboard for 'Priya', a local AI voice companion. Header with serif italic wordmark 'Priya.', status tiles 'BRAIN ready' 'VOICE ready', stat row 'FACTS 6' 'DIARY 4', Swiss minimal dark #0B0E0D with one teal accent #63E6D2, hairline dividers, no gradients, no emoji.";

const combos = [
  { label: "A bare+desktop full-error", args: { projectId: bare, prompt, deviceType: "desktop" } },
  { label: "B bare no-device", args: { projectId: bare, prompt } },
  { label: "C bare+DESKTOP", args: { projectId: bare, prompt, deviceType: "DESKTOP" } },
  { label: "D bare+desktop+flash", args: { projectId: bare, prompt, deviceType: "desktop", modelId: "gemini-2.5-flash" } },
  { label: "E full+desktop+flash", args: { projectId: full, prompt, deviceType: "desktop", modelId: "gemini-2.5-flash" } },
];

for (const c of combos) {
  try {
    const res = await client.callTool({ name: "generate_screen_from_text", arguments: c.args });
    const text = (res.content ?? []).map((x) => x.text ?? "").join("\n");
    console.log(`\n[${c.label}] ${text.slice(0, 600)}`);
  } catch (e) {
    console.log(`\n[${c.label}] THROW: ${(e.message || "").slice(0, 200)}`);
  }
}
