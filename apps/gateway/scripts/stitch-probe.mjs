// Stitch MCP probe: connect to Google's Stitch MCP endpoint with the API key
// stored in the ZCode config, list its tools.
// Usage: node scripts/stitch-probe.mjs
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const cfg = JSON.parse(fs.readFileSync(process.env.APPDATA + "/../../.zcode/cli/config.json", "utf8"));
const stitch = cfg?.mcp?.servers?.stitch;
if (!stitch?.headers?.["X-Goog-Api-Key"]) {
  console.error("no stitch entry / api key in ~/.zcode/cli/config.json");
  process.exit(1);
}

const client = new Client({ name: "priya-dev", version: "0.1.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(stitch.url), {
  requestInit: { headers: stitch.headers },
}));
console.log("connected to stitch");

const tools = await client.listTools();
for (const t of tools.tools ?? []) {
  const props = Object.keys((t.inputSchema?.properties ?? {}));
  console.log(`\n● ${t.name}\n  ${t.description ?? ""}\n  args: ${props.join(", ") || "(none)"}`);
}
process.exit(0);
