import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { registerTool } from "./tools/registry.js";

export interface McpServerSpec { name: string; command?: string; args?: string[]; url?: string; headers?: Record<string, string> }
const clients = new Set<Client>();
let stopped = false;
export async function closeMcpServers(): Promise<void> {
  stopped = true;
  const pending = [...clients]; clients.clear();
  await Promise.allSettled(pending.map((client) => client.close()));
}
export async function connectMcpServers(specs: McpServerSpec[], log: (message: string) => void): Promise<string[]> {
  const connected: string[] = [];
  for (const spec of specs) {
    if (stopped) break;
    const client = new Client({ name: "priya-gateway", version: "0.1.0" });
    clients.add(client);
    try {
      if (spec.url) {
        const url = new URL(spec.url);
        try { await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: spec.headers } })); }
        catch {
          if (stopped) break;
          await client.connect(new SSEClientTransport(url, { requestInit: { headers: spec.headers } }));
        }
      } else await client.connect(new StdioClientTransport({ command: spec.command!, args: spec.args ?? [] }));
      if (stopped) { await client.close(); break; }
      const list = await client.listTools();
      if (stopped) break;
      for (const tool of list.tools ?? []) {
        registerTool({ name: `mcp.${spec.name}.${tool.name}`, description: tool.description ?? `MCP tool ${tool.name}`,
          argsSchema: JSON.stringify(tool.inputSchema), run: async (args, context) => {
            const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { signal: context?.signal, timeout: 60_000 });
            const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
            return content.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n") || "done";
          } });
      }
      connected.push(`${spec.name} (${list.tools?.length ?? 0} tools)`);
      log(`mcp: ${spec.name} connected`);
    } catch {
      clients.delete(client); await client.close().catch(() => {});
      log(`mcp: ${spec.name} connection failed`);
    }
  }
  return connected;
}
