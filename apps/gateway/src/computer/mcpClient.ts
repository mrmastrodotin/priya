import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PreparedToolAction, ToolDef, ToolExecutionContext, ToolTurn } from "../tools/registry.js";
import { captureIsCurrent, invalidateCapture } from "./capture.js";
import { consumeGrounding, resolveGrounding } from "./grounding.js";

const MAX_STEPS = 12;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_EDGE = 2048;
const MAX_TEXT = 20_000;
const ACTIONS = new Set(["key", "type", "mouse_move", "left_click", "left_click_drag", "right_click", "middle_click", "double_click", "scroll", "get_screenshot", "get_cursor_position"]);
const READ_ONLY = new Set(["get_screenshot", "get_cursor_position"]);
const DEFAULT_CWD = fileURLToPath(new URL("../..", import.meta.url));
const require = createRequire(import.meta.url);

export type ComputerMcpClient = Pick<Client, "connect" | "listTools" | "callTool" | "close">;
export type ComputerMcpTransport = Transport;
export interface ComputerMcpOptions {
  deps: {
    /** Private, managed screenshot directory; never a credential directory or public web root. */
    artifactRoot: string;
    clientFactory?: () => ComputerMcpClient;
    transportFactory?: (params: ConstructorParameters<typeof StdioClientTransport>[0]) => ComputerMcpTransport;
    /** Trusted application/test dependency, not a tool argument. Production resolves the pinned local package. */
    resolveEntryPath?: () => string | Promise<string>;
  };
  cwd?: string;
  registerTool?: (tool: ToolDef) => void;
  timeoutMs?: number;
  closeTimeoutMs?: number;
  /** False cannot disable the conservative approval policy for desktop input. */
  requireConfirmation?: boolean;
}
export interface ComputerMcpStatus {
  state: "idle" | "starting" | "ready" | "closing" | "closed" | "failed";
  connected: boolean;
  tools: string[];
  error?: string;
}

function deadline(value: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error("Invalid computer MCP deadline");
  return value;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function compactSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactSchema);
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !["description", "title", "$comment", "examples", "default"].includes(key)).map(([key, child]) => [key, compactSchema(child)]));
}

function freezeJson<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}
function snapshot(args: Record<string, unknown>): { args: Record<string, unknown>; confirmation: boolean } {
  if (!record(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) throw new Error("Computer arguments must be a JSON object");
  const json = JSON.stringify(args);
  if (!json || json.length > MAX_TEXT) throw new Error("Computer arguments exceed the local limit");
  const copy = JSON.parse(json) as Record<string, unknown>;
  // Reject non-JSON values rather than silently coercing NaN/undefined into other inputs.
  const validateJson = (value: unknown, depth: number): void => {
    if (depth > 24) throw new Error("Computer arguments are nested too deeply");
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number" && Number.isFinite(value)) return;
    if (Array.isArray(value)) { for (const child of value) validateJson(child, depth + 1); return; }
    if (record(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      for (const [key, child] of Object.entries(value)) {
        if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Unsafe computer argument property");
        validateJson(child, depth + 1);
      }
      return;
    }
    throw new Error("Computer arguments must contain only finite JSON values");
  };
  validateJson(args, 0);
  if (copy.confirmBeforeAction !== undefined && typeof copy.confirmBeforeAction !== "boolean") throw new Error("confirmBeforeAction must be boolean");
  const confirmation = copy.confirmBeforeAction === true;
  delete copy.confirmBeforeAction;
  return { args: freezeJson(copy), confirmation };
}

function validateKnown(args: Record<string, unknown>): void {
  // captureId is the caller's own provenance token: it proves the coordinate was
  // grounded on the live screenshot. It is checked and then stripped, so the
  // native tool never receives it.
  if (Object.keys(args).some((key) => !["action", "coordinate", "text", "captureId", "groundingId"].includes(key)) || typeof args.action !== "string" || !ACTIONS.has(args.action)) {
    throw new Error("Invalid computer action or unknown argument");
  }
  if (args.captureId !== undefined && (typeof args.captureId !== "string" || args.captureId.length > 120)) {
    throw new Error("captureId must be a short string from locateOnScreen");
  }
  if (args.groundingId !== undefined && (typeof args.groundingId !== "string" || args.groundingId.length > 120)) {
    throw new Error("groundingId must be a short id from locateOnScreen");
  }
  const action = args.action;
  // A pointer action must name a runtime grounding record, not a raw point the
  // planner made up. Inline coordinates stay accepted for screenshot-free
  // read-only actions only; anything that moves the pointer or types needs
  // provenance. Keyboard actions legitimately carry no coordinate.
  const pointerAction = ["mouse_move", "left_click", "left_click_drag", "right_click", "middle_click", "double_click", "scroll"].includes(action);
  if (pointerAction && args.groundingId === undefined) {
    throw new Error("Pointer actions require a groundingId issued by locateOnScreen; raw coordinates are not accepted from the planner");
  }
  if (args.groundingId !== undefined && !pointerAction) {
    throw new Error("groundingId is only meaningful for pointer actions");
  }
  if (args.coordinate !== undefined && (!Array.isArray(args.coordinate) || args.coordinate.length !== 2 || args.coordinate.some((v) => !Number.isSafeInteger(v) || Number(v) < 0 || Number(v) >= MAX_IMAGE_EDGE))) {
    throw new Error("coordinate must be two nonnegative IMAGE-space integer pixels below 2048");
  }
  if (args.text !== undefined && (typeof args.text !== "string" || args.text.length > MAX_TEXT || args.text.includes("\0") || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u.test(args.text))) throw new Error("Invalid computer text");
  if (READ_ONLY.has(action) && (args.coordinate !== undefined || args.text !== undefined)) throw new Error("Screenshot/cursor actions do not accept coordinate or text");
  if (["key", "type", "scroll"].includes(action) && (typeof args.text !== "string" || !args.text.length)) throw new Error("This computer action requires text");
  // A pointer action is satisfied by a grounding record; the runtime injects the
  // point. Inline coordinates alone are never enough.
  if (["mouse_move", "left_click_drag", "scroll"].includes(action) && args.groundingId === undefined) throw new Error("This computer action requires a groundingId from locateOnScreen");
  if (["key", "type"].includes(action) && args.coordinate !== undefined) throw new Error("Keyboard actions do not accept coordinate");
  if (!["key", "type", "scroll"].includes(action) && args.text !== undefined) throw new Error("This computer action does not accept text");
  if (action === "key" && (String(args.text).length > 256 || /[\x00-\x1f\x7f]/.test(String(args.text)))) throw new Error("Invalid key command");
  if (action === "scroll" && (!/^(up|down|left|right)(:[1-9][0-9]{0,4})?$/.test(String(args.text)) || Number(String(args.text).split(":")[1] ?? 300) > 10_000)) throw new Error("Invalid scroll direction or amount");
}

/** Resolves a local installed 1.8.0 entry, never an npm/npx wrapper or remote download. */
async function installedEntry(): Promise<string> {
  let entry: string | undefined;
  try { entry = require.resolve("computer-use-mcp"); } catch { /* Try the local package's bin below. */ }
  let manifest: string;
  try { manifest = require.resolve("computer-use-mcp/package.json"); }
  catch {
    if (!entry) throw new Error("Install the pinned local computer-use-mcp@1.8.0 package first");
    manifest = path.join(path.dirname(path.dirname(entry)), "package.json");
  }
  const pkg = JSON.parse(await fs.readFile(manifest, "utf8")) as Record<string, unknown>;
  if (pkg.name !== "computer-use-mcp" || pkg.version !== "1.8.0" || pkg.license !== "MIT") throw new Error("Computer MCP requires the local MIT computer-use-mcp@1.8.0 package");
  const root = await fs.realpath(path.dirname(manifest));
  const bin = typeof pkg.bin === "string" ? pkg.bin : record(pkg.bin) ? pkg.bin["computer-use-mcp"] : undefined;
  if (typeof bin === "string") entry = path.resolve(root, bin);
  if (!entry) throw new Error("The local computer MCP package has no entry point");
  entry = await fs.realpath(entry);
  if (path.relative(root, entry) !== path.join("dist", "main.js") || !(await fs.stat(entry)).isFile()) throw new Error("Unexpected local computer MCP entry point");
  return entry;
}

function serverEnvironment(): Record<string, string> {
  // Override every SDK default so absent/unsafe values cannot be re-inherited at spawn.
  const keys = ["APPDATA", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PROCESSOR_ARCHITECTURE", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERNAME", "USERPROFILE", "PROGRAMFILES", "HOME", "LOGNAME", "SHELL", "TERM", "USER"];
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    env[key] = value && !value.startsWith("()") && !value.includes("\0") ? value : "";
  }
  const systemRoot = env.SYSTEMROOT;
  env.PATH = [path.dirname(process.execPath), ...(process.platform === "win32" && systemRoot ? [path.join(systemRoot, "System32"), systemRoot] : process.platform !== "win32" ? ["/usr/bin", "/bin"] : [])].join(path.delimiter);
  env.MCP_TRANSPORT = "stdio";
  return env;
}

function pngResult(result: unknown): { bytes: Buffer; data: string; width: number; height: number } {
  if (!record(result) || !Array.isArray(result.content)) throw new Error("Invalid screenshot response");
  const images = result.content.filter((item: unknown) => record(item) && item.type === "image");
  if (images.length !== 1) throw new Error("Screenshot must contain exactly one PNG");
  const image = images[0] as Record<string, unknown>;
  if (image.mimeType !== "image/png" || typeof image.data !== "string" || image.data.length % 4 !== 0 || image.data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) throw new Error("Invalid or oversized screenshot PNG");
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.length > MAX_IMAGE_BYTES || bytes.length < 45 || bytes.toString("base64") !== image.data || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") throw new Error("Invalid screenshot PNG header");
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) throw new Error("Screenshot dimensions/header exceed the local bounds");
  const bitDepths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
  if (!bitDepths[bytes[25]]?.includes(bytes[24])) throw new Error("Invalid screenshot PNG encoding");
  let offset = 33, idat = false, ended = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString("ascii", offset + 4, offset + 8);
    if (length > bytes.length - offset - 12 || type === "IHDR") throw new Error("Invalid screenshot PNG chunks");
    if (type === "IDAT") idat = true;
    offset += length + 12;
    if (type === "IEND") { ended = length === 0 && offset === bytes.length; break; }
  }
  if (!idat || !ended) throw new Error("Truncated screenshot PNG");
  let metadata: Record<string, unknown> | undefined;
  for (const item of result.content) {
    if (record(item) && item.type === "text" && typeof item.text === "string" && item.text.length <= 1024) {
      try {
        const value: unknown = JSON.parse(item.text);
        if (record(value) && ("image_width" in value || "image_height" in value)) {
          if (metadata) throw new Error("Duplicate screenshot metadata");
          metadata = value;
        }
      } catch { throw new Error("Invalid screenshot dimensions metadata"); }
    }
  }
  if (metadata?.image_width !== width || metadata.image_height !== height) throw new Error("Screenshot PNG and dimensions metadata disagree");
  return { bytes, data: image.data, width, height };
}

async function privateDirectory(root: string): Promise<void> {
  const absolute = path.resolve(root);
  const parts = path.relative(path.parse(absolute).root, absolute).split(path.sep);
  let current = path.parse(absolute).root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Screenshot directory ancestors must be real directories, not links");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await fs.mkdir(current, { mode: 0o700 });
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Screenshot directory changed unexpectedly");
    }
  }
  if (path.resolve(await fs.realpath(absolute)).toLowerCase() !== absolute.toLowerCase()) throw new Error("Screenshot directory must not use symlinks");
}
async function pruneArtifacts(root: string): Promise<void> {
  const own = /^priya-computer-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;
  const files: Array<{ filePath: string; modified: number }> = [];
  for (const name of await fs.readdir(root)) {
    if (!own.test(name)) continue;
    const filePath = path.join(root, name), stat = await fs.lstat(filePath);
    if (stat.isFile() && !stat.isSymbolicLink()) files.push({ filePath, modified: stat.mtimeMs });
  }
  files.sort((a, b) => b.modified - a.modified);
  for (let i = 0; i < files.length; i++) {
    if (i >= 23 || Date.now() - files[i].modified > 24 * 60 * 60 * 1000) await fs.unlink(files[i].filePath);
  }
}

/** Only start/discovery touches the server automatically. No implicit screenshots or input. */
export function createComputerMcp(options: ComputerMcpOptions) {
  const cwd = path.resolve(options.cwd ?? DEFAULT_CWD);
  const root = options.deps.artifactRoot;
  const rootRelative = path.relative(path.resolve(root), cwd);
  const rootContainsCwd = !path.isAbsolute(rootRelative) && rootRelative !== ".." && !rootRelative.startsWith(`..${path.sep}`);
  if (!path.isAbsolute(options.cwd ?? DEFAULT_CWD) || !path.isAbsolute(root) || /(?:^|[\\/])(?:secrets?|credentials?|\.ssh|\.aws|\.azure|\.gcloud|public)(?:[\\/]|$)/i.test(root) || path.resolve(root) === path.parse(path.resolve(root)).root || rootContainsCwd) throw new Error("Use an absolute private managed screenshot directory, outside credential/public directories");
  const timeoutMs = deadline(options.timeoutMs ?? 30_000, 120_000);
  // SDK stdio close allows up to two 2s waits before SIGKILL.
  const closeTimeoutMs = deadline(options.closeTimeoutMs ?? 5_000, 10_000);
  const shutdown = new AbortController();
  const schemas = new AjvJsonSchemaValidator();
  const entries = new Map<string, { native: string; tool: ToolDef; validate: JsonSchemaValidator<unknown> | undefined }>();
  let state: ComputerMcpStatus["state"] = "idle";
  let error: string | undefined;
  let client: ComputerMcpClient | undefined, transport: ComputerMcpTransport | undefined;
  let starting: Promise<string[]> | undefined, closing: Promise<void> | undefined;
  let busy = false;

  function status(): ComputerMcpStatus { return { state, connected: state === "ready", tools: [...entries.keys()], ...(error ? { error } : {}) }; }
  async function close(): Promise<void> {
    if (closing) return closing;
    state = state === "failed" ? "failed" : "closing";
    shutdown.abort(new Error("Computer MCP closed"));
    closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Start both closes: a client that never completed connect may not own the transport yet.
        await Promise.race([
          Promise.allSettled([Promise.resolve().then(() => client?.close()), Promise.resolve().then(() => transport?.close())]),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, closeTimeoutMs); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (state !== "failed") state = "closed";
      }
    })();
    return closing;
  }
  async function bounded<T>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const combined = AbortSignal.any([shutdown.signal, controller.signal, ...(signal ? [signal] : [])]);
    combined.throwIfAborted();
    let onAbort: () => void = () => {};
    const timer = setTimeout(() => controller.abort(new Error("Computer MCP deadline")), timeoutMs);
    try {
      return await Promise.race([
        Promise.resolve().then(() => { combined.throwIfAborted(); return work(combined); }),
        new Promise<never>((_, reject) => { onAbort = () => reject(new Error("Computer MCP request aborted")); combined.addEventListener("abort", onAbort, { once: true }); if (combined.aborted) onAbort(); }),
      ]);
    } finally { clearTimeout(timer); combined.removeEventListener("abort", onAbort); }
  }
  function contextTurn(context?: ToolExecutionContext): ToolTurn {
    if (!context?.turn || !context.signal || !context.turn.signal || !context.turn.id) throw new Error("Computer calls require the current ToolExecutionContext.turn; no standalone bypass");
    context.signal.throwIfAborted(); context.turn.signal.throwIfAborted(); shutdown.signal.throwIfAborted();
    if (!Number.isSafeInteger(context.turn.computerSteps) || context.turn.computerSteps < 0 || !Number.isSafeInteger(context.turn.maxComputerSteps) || context.turn.maxComputerSteps < 1) throw new Error("Invalid computer turn budget");
    return context.turn;
  }
  function validate(name: string, args: Record<string, unknown>) {
    const entry = entries.get(name) ?? [...entries.values()].find((item) => item.native === name);
    if (!entry) throw new Error("Unknown discovered computer MCP tool");
    const input = snapshot(args);
    if (entry.native === "computer") validateKnown(input.args);
    if (!entry.validate && entry.native !== "computer") throw new Error("Unsupported tool schema; computer input refused safely");
    // The provider's schema knows nothing about our provenance tokens, so they
    // are validated above and excluded from the schema check.
    const forSchema: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input.args)) {
      if (key !== "captureId" && key !== "groundingId") forSchema[key] = value;
    }
    if (entry.validate && !entry.validate(forSchema).valid) throw new Error("Computer arguments do not match the discovered tool schema");
    const readonly = entry.native === "computer" && READ_ONLY.has(String(input.args.action));
    return { entry, ...input, readonly };
  }
  /**
   * Validate that input is safe to perform and return the point to use.
   *
   * The approved argument object is frozen, so the resolved point is returned
   * rather than written back: the planner can never influence the pixel, and the
   * frozen invocation the owner approved keeps its exact bytes.
   */
  function inputGuard(args: Record<string, unknown>, turn: ToolTurn): [number, number] | undefined {
    const observation = turn.observation;
    if (!observation?.seen) throw new Error("Call get_screenshot and have the parent vision loop analyze it before computer input");
    if (!Number.isSafeInteger(observation.width) || !Number.isSafeInteger(observation.height) || observation.width < 1 || observation.height < 1 || observation.width > MAX_IMAGE_EDGE || observation.height > MAX_IMAGE_EDGE || observation.mimeType !== "image/png") throw new Error("Invalid analyzed screenshot observation; call get_screenshot");
    // A grounded coordinate must still belong to the live capture. This is the
    // last gate before a real click lands somewhere.
    if (typeof args.captureId === "string" && !captureIsCurrent(turn, args.captureId)) {
      throw new Error("These coordinates belong to an older screenshot. Take a fresh screenshot and locate the control again.");
    }
    if (Array.isArray(args.coordinate) && (Number(args.coordinate[0]) >= observation.width || Number(args.coordinate[1]) >= observation.height)) throw new Error("coordinate is outside the analyzed screenshot IMAGE space; do not scale coordinates yourself");
    // Resolve the runtime grounding record. A planner cannot influence the pixel.
    if (typeof args.groundingId === "string") {
      const record = resolveGrounding(args.groundingId, turn);
      const supplied = Array.isArray(args.coordinate) ? args.coordinate : undefined;
      if (supplied && (Number(supplied[0]) !== record.x || Number(supplied[1]) !== record.y)) {
        throw new Error("The supplied coordinate does not match the grounding record; the runtime will not accept an altered point");
      }
      if (record.x >= observation.width || record.y >= observation.height) throw new Error("The grounding record is outside the analyzed screenshot");
      return [record.x, record.y];
    }
    return Array.isArray(args.coordinate) ? [Number(args.coordinate[0]), Number(args.coordinate[1])] : undefined;
  }
  async function capture(result: unknown, turn: ToolTurn, signal: AbortSignal): Promise<string> {
    const png = pngResult(result);
    await privateDirectory(root);
    await pruneArtifacts(root);
    signal.throwIfAborted();
    const filePath = path.join(root, `priya-computer-${randomUUID()}.png`);
    await fs.writeFile(filePath, png.bytes, { flag: "wx", mode: 0o600 });
    if (signal.aborted) { await fs.unlink(filePath).catch(() => {}); signal.throwIfAborted(); }
    // A new capture retires any coordinates grounded on the previous one.
    invalidateCapture(turn);
    turn.observation = { filePath, data: png.data, mimeType: "image/png", width: png.width, height: png.height, seen: false };
    return JSON.stringify({ filePath, mimeType: "image/png", image_width: png.width, image_height: png.height, coordinateSpace: "image", seen: false, note: "Local screenshot saved; the parent vision loop must analyze it before input. Do not expose this private image or scale its coordinates." });
  }
  async function invoke(input: ReturnType<typeof validate>, context?: ToolExecutionContext): Promise<string> {
    const turn = contextTurn(context);
    if (state !== "ready" || !client) throw new Error("Computer MCP is not ready; startup/discovery must complete first");
    if (busy) throw new Error("Another computer MCP call is in progress; do not run desktop actions concurrently");
    if (turn.computerSteps >= Math.min(MAX_STEPS, turn.maxComputerSteps)) throw new Error("Computer turn step limit reached (maximum 12 native calls including screenshots)");
    const resolvedPoint = input.readonly ? undefined : inputGuard(input.args, turn);
    const isScreenshot = input.entry.native === "computer" && input.args.action === "get_screenshot";
    const signal = AbortSignal.any([context!.signal, turn.signal]);
    busy = true;
    try {
      return await bounded(async (callSignal) => {
        // Exactly one debit immediately before each native call, including failures; never retry.
        callSignal.throwIfAborted();
        turn.computerSteps++;
        if ((!input.readonly || isScreenshot) && turn.observation) turn.observation.seen = false;
        // captureId/groundingId are our provenance tokens, not provider fields.
        // Build the native arguments from a frozen copy so the provider still
        // receives exactly what was approved, with the runtime's resolved point.
        const nativeArgs: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(input.args)) {
          if (key !== "captureId" && key !== "groundingId" && key !== "coordinate") nativeArgs[key] = value;
        }
        if (resolvedPoint) nativeArgs.coordinate = [resolvedPoint[0], resolvedPoint[1]];
        Object.freeze(nativeArgs);
        if (Array.isArray(nativeArgs.coordinate)) Object.freeze(nativeArgs.coordinate);
        // The record is spent before the click: a retry cannot click twice.
        if (typeof input.args.groundingId === "string") consumeGrounding(input.args.groundingId);
        const result = await client!.callTool({ name: input.entry.native, arguments: nativeArgs }, undefined, { signal: callSignal, timeout: timeoutMs, resetTimeoutOnProgress: false });
        callSignal.throwIfAborted();
        // Any input changes the screen, so grounded coordinates are spent.
        if (!input.readonly) invalidateCapture(turn);
        if (!record(result) || result.isError) throw new Error("Computer MCP returned a failure");
        if (isScreenshot) return capture(result, turn, callSignal);
        if (!Array.isArray(result.content) || result.content.length > 100) throw new Error("Invalid computer MCP response");
        const texts: string[] = [];
        for (const item of result.content) {
          if (!record(item) || item.type !== "text" || typeof item.text !== "string" || item.text.length > MAX_TEXT) throw new Error("Unexpected/oversized computer MCP response content");
          texts.push(item.text);
        }
        const text = texts.join("\n");
        if (text.length > MAX_TEXT) throw new Error("Computer MCP response exceeds the local limit");
        if (input.readonly) {
          const cursor: unknown = JSON.parse(text);
          if (!record(cursor) || !Number.isSafeInteger(cursor.x) || !Number.isSafeInteger(cursor.y) || Number(cursor.x) < 0 || Number(cursor.y) < 0 || Number(cursor.x) > MAX_IMAGE_EDGE || Number(cursor.y) > MAX_IMAGE_EDGE) throw new Error("Invalid IMAGE-space cursor response");
        }
        return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ") || "Computer MCP call completed; call get_screenshot and analyze it before further input.";
      }, signal);
    } catch {
      state = "failed";
      error = "Computer MCP failed or timed out; closed without retry. An input outcome may be unknown. Do not retry automatically.";
      await close();
      throw new Error(error);
    } finally { busy = false; }
  }
  async function execute(name: string, args: Record<string, unknown>, context?: ToolExecutionContext): Promise<string> {
    contextTurn(context);
    const input = validate(name, args);
    // Only genuine input needs an approval; a read-only observation never does,
    // and a model-supplied confirmation flag cannot change that.
    if (!input.readonly) throw new Error("Approval required: prepare and confirm this exact computer action before execution. Before input, call get_screenshot and have the parent vision loop analyze it.");
    return invoke(input, context);
  }
  async function prepare(name: string, args: Record<string, unknown>, context?: ToolExecutionContext): Promise<PreparedToolAction> {
    const turn = contextTurn(context);
    const input = validate(name, args);
    // Resolve and validate the runtime point at preparation time so the preview
    // shows exactly what will happen; the point is revalidated at execution.
    const preparedPoint = input.readonly ? undefined : inputGuard(input.args, turn);
    const preparedObservation = turn.observation;
    const turnId = turn.id;
    let consumed = false;
    return {
      preview: `Desktop GUI action with broad access; input can send messages or change/delete data. Exact target: ${JSON.stringify({ tool: input.entry.native, ...input.args, ...(preparedPoint ? { resolvedPoint: preparedPoint } : {}) })}.`,
      approval: "whatsapp-risky",
      release: () => { consumed = true; },
      execute: async (executionContext) => {
        if (consumed) throw new Error("Computer approval already consumed or cancelled");
        consumed = true;
        const executingTurn = contextTurn(executionContext);
        if (executingTurn !== turn || executingTurn.id !== turnId) throw new Error("Computer approval must execute in the same context turn as preparation");
        context!.signal.throwIfAborted();
        if (!input.readonly && executingTurn.observation !== preparedObservation) throw new Error("Screenshot changed after approval preparation; prepare again against the current analyzed screenshot");
        return invoke(input, executionContext);
      },
    };
  }
  async function start(): Promise<string[]> {
    if (state === "ready") return [...entries.keys()];
    if (state === "starting" && starting) return starting;
    if (state !== "idle") throw new Error("Computer MCP cannot restart after close/failure; create a new instance explicitly");
    state = "starting";
    starting = (async () => {
      try {
        await bounded(async (signal) => {
          if (!(await fs.stat(cwd)).isDirectory()) throw new Error("Trusted computer MCP cwd is not a directory");
          const entryPath = await (options.deps.resolveEntryPath ?? installedEntry)();
          if (!path.isAbsolute(entryPath) || path.extname(entryPath) !== ".js" || !(await fs.stat(entryPath)).isFile()) throw new Error("Invalid trusted local computer MCP entry");
          signal.throwIfAborted();
          client = options.deps.clientFactory?.() ?? new Client({ name: "priya-computer", version: "0.1.0" });
          transport = options.deps.transportFactory?.({ command: process.execPath, args: [entryPath], cwd, env: serverEnvironment(), stderr: "ignore", maxBufferSize: 16 * 1024 * 1024 }) ?? new StdioClientTransport({ command: process.execPath, args: [entryPath], cwd, env: serverEnvironment(), stderr: "ignore", maxBufferSize: 16 * 1024 * 1024 });
          await client.connect(transport, { signal, timeout: timeoutMs });
          signal.throwIfAborted();
          const discovered: Tool[] = [];
          const cursors = new Set<string>();
          let cursor: string | undefined;
          for (let page = 0; page < 100; page++) {
            const list = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: timeoutMs });
            signal.throwIfAborted();
            if (!Array.isArray(list.tools) || discovered.length + list.tools.length > 1000) throw new Error("Invalid/excessive computer tool discovery");
            discovered.push(...list.tools);
            if (!list.nextCursor) break;
            if (page === 99 || cursors.has(list.nextCursor)) throw new Error("Computer tool discovery pagination did not terminate");
            cursors.add(list.nextCursor); cursor = list.nextCursor;
          }
          const names = new Set<string>();
          for (const native of discovered) {
            if (!/^[A-Za-z0-9_.-]{1,128}$/.test(native.name) || names.has(native.name)) throw new Error("Invalid/duplicate computer tool name");
            names.add(native.name);
          }
          if (!names.has("computer")) throw new Error("Pinned computer MCP did not expose its computer tool");
          for (const native of discovered) {
            const name = `mcp.computer.${native.name}`;
            let validator: JsonSchemaValidator<unknown> | undefined;
            try { validator = schemas.getValidator(native.inputSchema); } catch { /* Unknown unsupported schemas remain registered, but cannot execute. */ }
            const schema = record(native.inputSchema) ? { ...native.inputSchema, properties: { ...(record(native.inputSchema.properties) ? native.inputSchema.properties : {}), confirmBeforeAction: { type: "boolean", description: "Request approval; false never opts out of desktop input approval." } } } : native.inputSchema;
            const tool: ToolDef = {
              name,
              description: `Local desktop MCP ${native.name}. Current turn required. Call get_screenshot and analyze it before input; inputs need whatsapp-risky approval. Native calls including screenshots consume a maximum of 12 steps. Coordinates are screenshot IMAGE pixels, forwarded unchanged.`,
              argsSchema: native.name === "computer"
                ? '{"action": "get_screenshot"|"get_cursor_position"|"key"|"type"|"left_click"|"double_click"|"right_click"|"mouse_move"|"scroll", "text"?: string(ONLY for key/type/scroll), "groundingId"?: string(ONLY for pointer actions, from locateOnScreen)}'
                : JSON.stringify(compactSchema(schema)),
              timeoutMs: timeoutMs + closeTimeoutMs + 100,
              requiresConfirmation: (args) => {
                try {
                  const input = validate(name, args);
                  // Trusted metadata decides: read-only observations never prompt,
                  // and the model's confirmBeforeAction can only add approval for a
                  // mutation — it can never opt itself out of it.
                  if (input.readonly) return false;
                  return true;
                } catch { return true; }
              },
              run: (args, context) => execute(name, args, context),
              prepare: (args, context) => prepare(name, args, context),
            };
            entries.set(name, { native: native.name, tool, validate: validator });
          }
          signal.throwIfAborted();
          for (const entry of entries.values()) options.registerTool?.(entry.tool);
        });
        shutdown.signal.throwIfAborted(); state = "ready";
        return [...entries.keys()];
      } catch {
        state = "failed"; error = "Computer MCP startup/discovery failed; closed without GUI calls or retry.";
        await close(); throw new Error(error);
      }
    })();
    return starting;
  }
  return {
    start, close, status,
    get toolsName(): string[] { return [...entries.keys()]; },
    get tools(): ToolDef[] { return [...entries.values()].map((entry) => entry.tool); },
    screenshot: (context: ToolExecutionContext) => execute("computer", { action: "get_screenshot" }, context),
    cursor: (context: ToolExecutionContext) => execute("computer", { action: "get_cursor_position" }, context),
    execute, prepare,
  };
}
