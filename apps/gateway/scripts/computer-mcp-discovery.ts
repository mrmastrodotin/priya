import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createComputerMcp } from "../src/computer/mcpClient.js";
const temporary = await fs.mkdtemp(path.resolve(os.tmpdir(), "priya-mcp-discovery-"));
const artifactRoot = path.resolve(temporary, "artifacts");
if (!artifactRoot.startsWith(temporary + path.sep)) throw new Error("Invalid fixture root");
const computer = createComputerMcp({ deps: { artifactRoot }, timeoutMs: 20_000 });
try {
  const tools = await computer.start();
  console.log("PASS real local Windows MCP startup and schema discovery:", tools.join(", "));
  console.log("No screenshot, mouse, keyboard, or other tool was called.");
} finally { await computer.close(); await fs.rm(temporary, { recursive: true, force: true }); }
