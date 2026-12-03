import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface SubprocessRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  envAllowlist?: readonly string[];
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxStdinBytes?: number;
}
export interface SubprocessResult { stdout: string; stderr: string; exitCode: number }
export type SubprocessRunner = (request: SubprocessRequest) => Promise<SubprocessResult>;
export class SubprocessError extends Error {
  constructor(public readonly kind: "abort" | "timeout" | "output_limit" | "spawn" | "exit" | "input",
    message: string, public readonly stdout = "", public readonly stderr = "", public readonly exitCode: number | null = null) {
    super(message); this.name = "SubprocessError";
  }
}

const DEFAULT_ENV = ["SystemRoot", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "LANG", "LC_ALL"];
const UNSAFE_ENV = /(?:secret|token|password|passwd|credential|api.?key|private.?key|access.?key|auth|cookie|connection.?string)|(?:^|_)KEY$|^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|PSModulePath|BASH_ENV|ENV|COMSPEC|LD_.+|DYLD_.+)$/i;
export function sanitizedEnvironment(source: NodeJS.ProcessEnv = process.env, allowlist: readonly string[] = DEFAULT_ENV): NodeJS.ProcessEnv {
  if (allowlist.length > 128 || allowlist.some((name) => !/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(name))) throw new Error("Invalid environment allowlist");
  const output: NodeJS.ProcessEnv = Object.create(null);
  const allowed = new Set(allowlist.map((name) => name.toLowerCase()));
  for (const [name, value] of Object.entries(source)) {
    if (allowed.has(name.toLowerCase()) && !UNSAFE_ENV.test(name) && typeof value === "string" && !value.includes("\0") && value.length <= 32768) output[name] = value;
  }
  return output;
}
export function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number, name: string): number {
  const result = value === undefined ? fallback : value;
  if (typeof result !== "number" || !Number.isInteger(result) || result < minimum || result > maximum) throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  return result;
}
export function validateArguments(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 128 || value.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 16384)) throw new Error("Arguments must be an array of at most 128 bounded, NUL-free strings");
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > 65536) throw new Error("Argument array exceeds 64 KiB");
  return Object.freeze([...value]);
}
function absolutePath(value: unknown, name: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || /[\u0000-\u001f]/.test(value) || value.length > 4096) throw new Error(`${name} must be an absolute path`);
  if (process.platform === "win32" && /^(?:\\\\|\/\/)|^\\\\[?.]\\/.test(value)) throw new Error(`${name} cannot be a network or device path`);
  return value;
}
export async function validatedCwd(value: unknown): Promise<string> {
  const resolved = await fs.realpath(absolutePath(value, "cwd")).catch(() => { throw new Error("cwd does not exist"); });
  absolutePath(resolved, "cwd");
  if (!(await fs.stat(resolved)).isDirectory()) throw new Error("cwd must be a directory");
  return resolved;
}
export async function validatedExecutable(value: unknown, knownExecutables: Readonly<Record<string, string>> = {}): Promise<string> {
  let requested = value;
  if (typeof requested === "string" && !path.isAbsolute(requested)) {
    if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(requested) || !Object.hasOwn(knownExecutables, requested)) throw new Error("Executable must be absolute or an explicitly approved known executable name");
    requested = knownExecutables[requested];
  }
  const resolved = await fs.realpath(absolutePath(requested, "executable")).catch(() => { throw new Error("Executable does not exist"); });
  absolutePath(resolved, "executable");
  if (!(await fs.stat(resolved)).isFile()) throw new Error("Executable must be a regular file");
  if (process.platform === "win32" && !/\.(exe|com)$/i.test(resolved)) throw new Error("Windows executable must be .exe or .com; .cmd/.bat wrappers are not supported");
  if (process.platform !== "win32") await fs.access(resolved, fs.constants.X_OK).catch(() => { throw new Error("Executable is not executable"); });
  return resolved;
}
export function printableOutput(value: string): string {
  return value.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

// Never invoke a shell or discover wrappers. Every invocation owns only its spawned PID.
export async function runSubprocess(request: SubprocessRequest): Promise<SubprocessResult> {
  if (request.signal?.aborted) throw new SubprocessError("abort", "Action cancelled before launch; nothing was started");
  const args = validateArguments(request.args);
  const timeoutMs = boundedInteger(request.timeoutMs, 30000, 1, 120000, "timeoutMs");
  const maxOutputBytes = boundedInteger(request.maxOutputBytes, 65536, 1, 1048576, "maxOutputBytes");
  const maxStdinBytes = boundedInteger(request.maxStdinBytes, 65536, 1, 1048576, "maxStdinBytes");
  if (request.stdin !== undefined && (typeof request.stdin !== "string" || Buffer.byteLength(request.stdin, "utf8") > maxStdinBytes)) throw new SubprocessError("input", "Request input exceeds its byte limit");
  const executable = await validatedExecutable(request.executable);
  const cwd = await validatedCwd(request.cwd);
  const env = sanitizedEnvironment(request.env, request.envAllowlist);
  if (request.signal?.aborted) throw new SubprocessError("abort", "Action cancelled before launch; nothing was started");
  const taskkill = process.platform === "win32"
    ? await validatedExecutable(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe")) : undefined;
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    let closed = false;
    let exited = false;
    let started = false;
    let stopped: SubprocessError | undefined;
    let bytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let killTimer: NodeJS.Timeout | undefined;
    let timeout: NodeJS.Timeout | undefined;
    const text = (chunks: Buffer[]) => printableOutput(Buffer.concat(chunks).toString("utf8"));
    const cleanup = () => { if (timeout) clearTimeout(timeout); if (killTimer) clearTimeout(killTimer); request.signal?.removeEventListener("abort", abort); };
    const killOwned = () => {
      if (closed || exited || !started || !child.pid) return;
      if (taskkill) {
        const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore", env: sanitizedEnvironment(process.env) });
        killer.on("error", () => { if (!closed && !exited) child.kill("SIGKILL"); });
        killer.on("exit", (code) => { if (code !== 0 && !closed && !exited) child.kill("SIGKILL"); });
        const killerTimer = setTimeout(() => { if (killer.exitCode === null) killer.kill("SIGKILL"); }, 2500);
        killer.once("close", () => clearTimeout(killerTimer));
      } else child.kill("SIGKILL");
      killTimer = setTimeout(() => {
        if (closed) return;
        if (!exited) child.kill("SIGKILL"); child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy();
      }, 3000);
    };
    const stop = (error: SubprocessError) => {
      if (closed || stopped) return;
      stopped = error; child.stdin?.destroy();
      if (exited) { child.stdout?.destroy(); child.stderr?.destroy(); }
      else killOwned();
    };
    const abort = () => stop(new SubprocessError("abort", "Action cancelled; owned process terminated. Partial effects may have occurred; do not retry automatically"));
    try { child = spawn(executable, [...args], { cwd, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }); }
    catch { reject(new SubprocessError("spawn", "Unable to start executable")); return; }
    const collect = (target: Buffer[], chunk: Buffer) => {
      if (closed || stopped) return;
      const remaining = maxOutputBytes - bytes;
      const bounded = chunk.subarray(0, Math.max(0, remaining));
      if (bounded.length) target.push(bounded);
      bytes += bounded.length;
      if (chunk.length > remaining) stop(new SubprocessError("output_limit", "Output byte limit exceeded; owned process terminated. Do not retry automatically"));
    };
    child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE" && !closed && !stopped) stop(new SubprocessError("input", "Unable to deliver bounded input; do not retry automatically")); });
    child.on("spawn", () => { started = true; if (stopped) killOwned(); });
    child.on("error", () => {
      if (closed) return; closed = true; cleanup(); reject(new SubprocessError("spawn", "Unable to start executable"));
    });
    child.on("exit", () => { exited = true; });
    child.on("close", (code) => {
      if (closed) return; closed = true; cleanup();
      if (stopped) { reject(new SubprocessError(stopped.kind, stopped.message, text(stdout), text(stderr), code)); return; }
      if (code !== 0) { reject(new SubprocessError("exit", "Executable exited unsuccessfully; do not retry automatically", text(stdout), text(stderr), code)); return; }
      resolve({ stdout: text(stdout), stderr: text(stderr), exitCode: 0 });
    });
    request.signal?.addEventListener("abort", abort, { once: true });
    timeout = setTimeout(() => stop(new SubprocessError("timeout", "Action timed out; owned process terminated. Partial effects may have occurred; do not retry automatically")), timeoutMs);
    if (request.signal?.aborted) abort();
    if (!stopped) child.stdin?.end(request.stdin ?? "", "utf8");
  });
}
