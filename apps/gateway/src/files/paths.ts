import fs, { constants, type Stats } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

interface AncestorSnapshot { filePath: string; realPath: string; identity: string }
export interface FileSnapshot {
  filePath: string;
  realPath: string;
  ancestors: AncestorSnapshot[];
  missingDirs: string[];
  identity: string | null;
  bytes: Buffer | null;
  hash: string | null;
  maxBytes: number;
}
export interface DirectorySnapshot {
  filePath: string;
  realPath: string;
  ancestors: AncestorSnapshot[];
  identity: string;
}
export interface FilePathPolicyOptions { allowedRoots?: string[] | "*"; deniedPaths?: string[] }
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const RESERVED = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
const SECRET = /(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|api[-_]?keys?|private[-_]?keys?)(?:$|[._-])/i;
const SECRET_NAMES = /^(?:\.env.*|\.?auth(?:entication|orization)?(?:[._-].*)?|\.?oauth(?:[._-].*)?|\.?(?:ssh|aws|azure|gnupg|kube)|\.(?:npmrc|netrc|pypirc)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i;

function windowsPath(file: string): boolean {
  return process.platform === "win32" || /^[a-z]:[\\/]/i.test(file) || file.includes("\\");
}
/** Boundary-aware, including case-insensitive Windows paths and different drives. */
export function isWithinPath(root: string, file: string): boolean {
  const windows = windowsPath(root) || windowsPath(file);
  const api = windows ? path.win32 : path;
  const relative = api.relative(windows ? root.toLowerCase() : root, windows ? file.toLowerCase() : file);
  return relative !== ".." && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative);
}

function validatePath(file: string, secrets = true): void {
  if (!file || file.length > 4096 || /[\u0000-\u001f\u007f<>|"?*]/u.test(file) || /^[\\/]{2}/.test(file) || /^\\\?\?\\/.test(file)) {
    throw new Error("Only bounded local file paths are allowed; device and network paths are refused");
  }
  let rest = file;
  if (/^[a-z]:[\\/]/i.test(rest)) {
    if (process.platform !== "win32") throw new Error("Windows drive paths require Windows");
    rest = rest.slice(2);
  }
  if (rest.includes(":")) throw new Error("Alternate data streams and drive-relative paths are refused");
  const parts = rest.split(/[\\/]/).filter(Boolean);
  if (parts.length > 128) throw new Error("File path has too many components");
  for (const part of parts) {
    if (part === "." || part === "..") continue;
    if (/[. ]$/.test(part) || RESERVED.test(part)) throw new Error("Trailing dots/spaces and reserved device names are refused");
    const compact = part.replace(/[._\s-]/g, "").toLowerCase();
    if (secrets && (SECRET.test(part) || SECRET_NAMES.test(part) || /credential/i.test(part) || compact.includes("whatsappauth"))) {
      throw new Error("Secret, credential, token and authentication paths are refused");
    }
  }
}

/** Only the current owner's home shorthand is supported, never ~another-user. */
function expandHome(file: string): string {
  if (file === "~" || /^~[\\/]/.test(file)) {
    const home = process.env.USERPROFILE ?? process.env.HOME;
    if (!home || !path.isAbsolute(home)) throw new Error("Home expansion requires an absolute USERPROFILE");
    return file === "~" ? home : `${home}${path.sep}${file.slice(2)}`;
  }
  if (file.startsWith("~")) throw new Error("Only ~ or ~/ home paths are supported");
  return file;
}
/** The owner says "Downloads", not "C:\\Users\\…\\Downloads". A bare known shell
 *  folder name resolves under the home directory, but only when that folder
 *  really exists there — otherwise it stays cwd-relative as before. */
const KNOWN_SHELL_FOLDERS = new Set(["downloads", "desktop", "documents", "pictures", "music", "videos"]);
function expandKnownFolder(file: string): string {
  if (file.includes("/") || file.includes("\\") || /^[a-z]:/i.test(file)) return file;
  if (!KNOWN_SHELL_FOLDERS.has(file.toLowerCase())) return file;
  const home = process.env.USERPROFILE ?? process.env.HOME;
  if (!home || !path.isAbsolute(home)) return file;
  // A named candidate that does not exist must not silently become a cwd path
  // the model then believes is the owner's folder.
  try { return fs.statSync(path.join(home, file)).isDirectory() ? path.join(home, file) : file; } catch { return file; }
}
function resolvePath(file: string, cwd: string, secrets: boolean): string {
  if (typeof file !== "string") throw new Error("File path must be a string");
  validatePath(file, secrets); // Before normalization can erase suspicious components.
  const expanded = expandKnownFolder(expandHome(file));
  validatePath(expanded, secrets);
  if (process.platform !== "win32" && expanded.includes("\\")) throw new Error("Backslash file paths require Windows");
  const resolved = path.resolve(cwd, expanded);
  validatePath(resolved, secrets);
  return resolved;
}
export function resolveFilePath(file: string, cwd = process.cwd()): string { return resolvePath(file, cwd, true); }

function samePath(a: string, b: string): boolean { return isWithinPath(a, b) && isWithinPath(b, a); }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function identity(stat: Stats, directory = false): string {
  const stable = [stat.dev, stat.ino, stat.mode, stat.birthtimeMs];
  // Directory timestamps/size change when staging; identity must not.
  return (directory ? stable : [...stable, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs]).join(":");
}

/** Canonicalize even a missing root without creating it. */
export function canonicalFilePath(file: string): string {
  let current = path.resolve(file);
  const suffix: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...suffix); }
    catch (error) {
      if (!missing(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current)); current = parent;
    }
  }
}

/** A frozen per-tool policy; explicit denial always wins over roots, even '*'. */
export function createFilePathPolicy(options: FilePathPolicyOptions = {}, cwd = process.cwd()) {
  const allowed = options.allowedRoots ?? "*";
  if (allowed !== "*" && (!Array.isArray(allowed) || allowed.length > 128 || allowed.some((root) => typeof root !== "string"))) throw new Error("Invalid allowedRoots");
  if (options.deniedPaths !== undefined && (!Array.isArray(options.deniedPaths) || options.deniedPaths.length > 128 || options.deniedPaths.some((file) => typeof file !== "string"))) throw new Error("Invalid deniedPaths");
  // Denied names may themselves be secrets. They configure prohibitions, not file access.
  const pairs = (values: string[]) => values.map((value) => {
    const logical = resolvePath(value, cwd, false);
    return { logical, canonical: canonicalFilePath(logical) };
  });
  const roots = allowed === "*" ? null : pairs([...allowed]);
  const denied = pairs([...(options.deniedPaths ?? [])]);
  const check = (value: string): string => {
    const raw = typeof value === "string" ? expandHome(value) : value;
    if (typeof raw === "string") {
      // Check the unnormalized walk too: denied/../safe must not erase explicit prohibitions.
      let prefix = path.isAbsolute(raw) ? path.parse(raw).root : cwd;
      const parts = (path.isAbsolute(raw) ? raw.slice(path.parse(raw).root.length) : raw).split(/[\\/]/).filter(Boolean);
      for (const part of parts) {
        prefix = path.resolve(prefix, part);
        if (denied.some((entry) => isWithinPath(entry.logical, prefix) || isWithinPath(entry.canonical, prefix))) throw new Error("File path traverses an explicitly denied path");
      }
    }
    const file = resolveFilePath(value, cwd);
    if (denied.some((entry) => isWithinPath(entry.logical, file) || isWithinPath(entry.canonical, file))) throw new Error("File path is explicitly denied");
    if (roots && !roots.some((root) => isWithinPath(root.logical, file))) throw new Error("File path is outside allowed roots");
    const canonical = canonicalFilePath(file);
    validatePath(canonical);
    if (denied.some((entry) => isWithinPath(entry.logical, canonical) || isWithinPath(entry.canonical, canonical))) throw new Error("Canonical file path is explicitly denied");
    if (roots && !roots.some((root) => isWithinPath(root.canonical, canonical))) throw new Error("Canonical file path is outside allowed roots");
    return file;
  };
  return { check };
}

/** Inspect every ancestor before opening anything; no links, junctions or filesystem aliases. */
function inspectNode(file: string, directory: boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const filePath = resolveFilePath(file);
  const root = path.parse(filePath).root;
  const parts = filePath.slice(root.length).split(path.sep).filter(Boolean);
  const ancestors: AncestorSnapshot[] = [];
  const missingDirs: string[] = [];
  let current = root; let realPath = root; let absent = false;
  let finalStat: Stats | undefined;
  for (let i = -1; i < parts.length; i++) {
    signal?.throwIfAborted();
    if (i >= 0) current = path.join(current, parts[i]);
    const final = i === parts.length - 1;
    if (absent) { realPath = path.join(realPath, parts[i]); if (!final) missingDirs.push(current); continue; }
    let stat: Stats;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (!missing(error) || i < 0) throw error;
      absent = true; realPath = path.join(realPath, parts[i]); if (!final) missingDirs.push(current); continue;
    }
    if (stat.isSymbolicLink()) throw new Error("File paths cannot contain links or junctions, including ancestors");
    const canonical = fs.realpathSync(current);
    if (!samePath(current, canonical)) throw new Error("File path resolves through a link, junction or filesystem alias");
    validatePath(canonical);
    realPath = canonical;
    if (!final) {
      if (!stat.isDirectory()) throw new Error("File ancestors must be directories");
      ancestors.push({ filePath: current, realPath: canonical, identity: identity(stat, true) });
    } else {
      if (directory ? !stat.isDirectory() : (!stat.isFile() || stat.nlink !== 1)) throw new Error(directory ? "Path must be a directory" : "Only regular, non-hardlinked files are allowed");
      finalStat = stat;
    }
  }
  if (directory && !finalStat) throw new Error("Directory does not exist");
  return { filePath, realPath, ancestors, missingDirs, finalStat };
}
export function inspectDirectoryPath(file: string, signal?: AbortSignal): DirectorySnapshot {
  const node = inspectNode(file, true, signal);
  return { filePath: node.filePath, realPath: node.realPath, ancestors: node.ancestors, identity: identity(node.finalStat!, true) };
}
export function revalidateDirectoryPath(snapshot: DirectorySnapshot, signal?: AbortSignal): void {
  const fresh = inspectDirectoryPath(snapshot.filePath, signal);
  if (fresh.realPath !== snapshot.realPath || fresh.identity !== snapshot.identity || JSON.stringify(fresh.ancestors) !== JSON.stringify(snapshot.ancestors)) throw new Error("Directory or parent path changed since inspection");
}

/** Read-only inspection: no links, no directories created, no reads beyond the cap. */
export function inspectFilePath(file: string, maxBytes: number, signal?: AbortSignal): FileSnapshot {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FILE_BYTES) throw new Error("Invalid file byte limit");
  const node = inspectNode(file, false, signal);
  const { filePath, realPath, ancestors, missingDirs, finalStat: fileStat } = node;
  if (fileStat && fileStat.size > maxBytes) throw new Error(`File exceeds the ${maxBytes}-byte limit`);
  const snapshot: FileSnapshot = { filePath, realPath, ancestors, missingDirs, identity: null, bytes: null, hash: null, maxBytes };
  if (!fileStat) return snapshot;
  const fd = fs.openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || identity(before) !== identity(fileStat)) throw new Error("File identity changed during inspection");
    const buffer = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const read = fs.readSync(fd, buffer, length, Math.min(64 * 1024, buffer.length - length), null);
      if (!read) break;
      length += read;
    }
    if (length > maxBytes || length !== before.size || identity(fs.fstatSync(fd)) !== identity(before) || identity(fs.lstatSync(filePath)) !== identity(before)) throw new Error("File size or identity changed during inspection");
    snapshot.identity = identity(before); snapshot.bytes = buffer.subarray(0, length);
    snapshot.hash = createHash("sha256").update(snapshot.bytes).digest("hex");
    return snapshot;
  } finally { fs.closeSync(fd); }
}

/** Re-read bytes/hash and file + ancestor identities immediately before committing. */
export function revalidateFilePath(snapshot: FileSnapshot, signal?: AbortSignal): void {
  const fresh = inspectFilePath(snapshot.filePath, snapshot.maxBytes, signal);
  if (fresh.realPath !== snapshot.realPath || fresh.identity !== snapshot.identity || fresh.hash !== snapshot.hash ||
      (snapshot.bytes !== null && (fresh.bytes === null || !snapshot.bytes.equals(fresh.bytes))) ||
      JSON.stringify(fresh.ancestors) !== JSON.stringify(snapshot.ancestors) || JSON.stringify(fresh.missingDirs) !== JSON.stringify(snapshot.missingDirs)) throw new Error("File or parent path changed since preparation; prepare a new action");
}
