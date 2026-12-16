import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFilesTools, type FilesToolDeps } from "../src/files/tools.js";
import { createFilePathPolicy, inspectDirectoryPath, inspectFilePath, isWithinPath, resolveFilePath } from "../src/files/paths.js";
import type { SubprocessRequest } from "../src/runtime/subprocess.js";

// All test writes are scoped beneath freshly created temporary directories, never drive roots.
const temp = fs.mkdtempSync(path.resolve(os.tmpdir(), "priya-files-"));
const cleanup = [temp];
function fixture(name: string): string {
  const file = path.resolve(temp, name);
  if (!isWithinPath(temp, file) || file === temp) throw new Error("Fixture escaped temporary root");
  return file;
}
function put(name: string, data: string | Buffer): string {
  const file = fixture(name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); return file;
}
const root = fixture("code"); fs.mkdirSync(root);
const backups = fixture("backups");
const base: FilesToolDeps = { exportsDir: fixture("exports"), codebaseRoot: root, cwd: root, maxBytes: 4096, backupDir: backups };
const tools = createFilesTools(base);
const get = (name: string, source = tools) => { const tool = source.find((tool) => tool.name === name); assert.ok(tool, name); return tool; };
let passed = 0;
async function test(name: string, body: () => void | Promise<void>) { await body(); passed++; console.log(`PASS ${name}`); }
const prepare = (name: string, args: Record<string, unknown>, source = tools) => get(name, source).prepare!(args);
function backupBytes(): Buffer[] {
  if (!fs.existsSync(backups)) return [];
  return fs.readdirSync(backups).map((name) => { assert.match(name, /^[0-9a-f-]{36}\.bak$/i); return fs.readFileSync(path.join(backups, name)); });
}
function minimalPdf(message: string): Buffer {
  const stream = `BT /F1 12 Tf 30 170 Td (${message}) Tj ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`];
  let data = "%PDF-1.4\n"; const offsets = [0];
  for (let index = 0; index < objects.length; index++) { offsets.push(Buffer.byteLength(data)); data += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`; }
  const xref = Buffer.byteLength(data);
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(data);
}
try {
  await test("prepared-only mutations, self/risky tags, frozen arguments and one-shot approvals", async () => {
    const target = put("code/entry.ts", "first");
    const args = { filePath: target, content: "second" };
    const write = await prepare("writeOrEditFile", args);
    assert.equal(write.approval, "whatsapp-self"); assert.match(write.preview, /Reply YES to allow/);
    assert.equal(fs.readFileSync(target, "utf8"), "first"); assert.equal(fs.existsSync(backups), false);
    for (const name of ["writeOrEditFile", "patchFile", "copyOrMoveFile", "revealInExplorer"]) assert.match(await get(name).run(args), /Approval required/);
    args.content = "bad"; await write.execute(); assert.equal(fs.readFileSync(target, "utf8"), "second");
    assert.ok(backupBytes().some((bytes) => bytes.toString() === "first")); await assert.rejects(write.execute(), /consumed/);
    const outside = put("outside/file.txt", "old");
    const risky = await prepare("writeOrEditFile", { filePath: outside, content: "new" }); assert.equal(risky.approval, "whatsapp-risky");
    risky.release?.(); await assert.rejects(risky.execute(), /cancelled/); assert.equal(fs.readFileSync(outside, "utf8"), "old");
  });
  await test("append, omitted overwrite, empty original backups and byte caps", async () => {
    const file = put("outside/append.txt", "one");
    await (await prepare("writeOrEditFile", { filePath: file, content: "two", mode: "append" })).execute();
    assert.equal(fs.readFileSync(file, "utf8"), "onetwo");
    await (await prepare("writeOrEditFile", { filePath: file, content: "replace" })).execute(); assert.equal(fs.readFileSync(file, "utf8"), "replace");
    const empty = put("outside/empty.txt", ""); const count = backupBytes().length;
    await (await prepare("writeOrEditFile", { filePath: empty, content: "x" })).execute(); assert.equal(backupBytes().length, count + 1);
    assert.ok(backupBytes().some((bytes) => bytes.length === 0));
    const missing = fixture("outside/newdir/new.txt"); const action = await prepare("writeOrEditFile", { filePath: missing, content: "new" });
    assert.equal(fs.existsSync(path.dirname(missing)), false); await action.execute(); assert.equal(fs.readFileSync(missing, "utf8"), "new");
    await assert.rejects(prepare("writeOrEditFile", { filePath: file, content: "x", mode: "bad" }), /mode/);
    await assert.rejects(prepare("writeOrEditFile", { filePath: file, content: "é".repeat(3000) }), /byte limit/);
    put("outside/full.txt", "x".repeat(4096)); await assert.rejects(prepare("writeOrEditFile", { filePath: fixture("outside/full.txt"), content: "x", mode: "append" }), /byte limit/);
  });
  await test("patch aliases, literal dollar replacement, overlapping ambiguity and BOM preservation", async () => {
    const file = put("outside/patch.txt", "prefix TARGET suffix"); const replacement = "$& $$ $` $'";
    await (await prepare("patchFile", { filePath: file, targetBlock: "TARGET", replacementBlock: replacement })).execute();
    assert.equal(fs.readFileSync(file, "utf8"), `prefix ${replacement} suffix`);
    await (await prepare("patchFile", { filePath: file, oldText: replacement, newText: "ALIAS" })).execute();
    assert.equal(fs.readFileSync(file, "utf8"), "prefix ALIAS suffix");
    await assert.rejects(prepare("patchFile", { filePath: file, targetBlock: "ALIAS", oldText: "OTHER", replacementBlock: "x" }), /Conflicting/);
    const ambiguous = put("outside/ambiguous.txt", "aaa");
    await assert.rejects(prepare("patchFile", { filePath: ambiguous, targetBlock: "aa", replacementBlock: "b" }), /exactly once/);
    await assert.rejects(prepare("patchFile", { filePath: ambiguous, targetBlock: "", replacementBlock: "b" }), /exactly once/);
    const bom = put("outside/bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("old")]));
    await (await prepare("patchFile", { filePath: bom, targetBlock: "old", replacementBlock: "new" })).execute();
    assert.deepEqual(fs.readFileSync(bom), Buffer.from("\ufeffnew"));
    const binary = put("outside/binary.txt", Buffer.from([0xff]));
    await assert.rejects(prepare("patchFile", { filePath: binary, targetBlock: "x", replacementBlock: "y" }));
  });
  await test("stale file/ancestor approvals and abort leave originals unchanged", async () => {
    const file = put("outside/stale.txt", "before"); const action = await prepare("patchFile", { filePath: file, oldText: "before", newText: "after" });
    fs.writeFileSync(file, "changed"); await assert.rejects(action.execute(), /changed/); assert.equal(fs.readFileSync(file, "utf8"), "changed");
    const missing = fixture("outside/appeared/new.txt"); const create = await prepare("writeOrEditFile", { filePath: missing, content: "new" });
    fs.mkdirSync(path.dirname(missing)); await assert.rejects(create.execute(), /changed/); assert.equal(fs.existsSync(missing), false);
    const cancelled = await prepare("writeOrEditFile", { filePath: file, content: "bad" }); const abort = new AbortController(); abort.abort(new Error("cancel fixture"));
    await assert.rejects(cancelled.execute({ signal: abort.signal }), /cancel fixture/); assert.equal(fs.readFileSync(file, "utf8"), "changed");
    await assert.rejects(cancelled.execute(), /consumed/);
  });
  await test("failed backup or staging never mutates original, no leftover stages", async () => {
    const file = put("outside/backup-fail.txt", "original"); const originalWrite = fs.writeFileSync;
    const action = await prepare("writeOrEditFile", { filePath: file, content: "bad" });
    fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).endsWith(".bak")) throw Object.assign(new Error("backup failed fixture"), { code: "EACCES" }); return originalWrite(...args);
    }) as typeof fs.writeFileSync;
    try { await assert.rejects(action.execute(), /backup failed/); } finally { fs.writeFileSync = originalWrite; }
    assert.equal(fs.readFileSync(file, "utf8"), "original"); assert.equal(fs.readdirSync(path.dirname(file)).some((name) => /^\.priya-.*\.tmp$/.test(name)), false);
    const badBackup = put("not-a-directory", "fixed");
    const badTools = createFilesTools({ ...base, backupDir: badBackup });
    await assert.rejects(prepare("patchFile", { filePath: file, targetBlock: "original", replacementBlock: "bad" }, badTools));
    assert.equal(fs.readFileSync(file, "utf8"), "original");
  });
  await test("root policy wildcard, boundaries, denied paths and home expansion", async () => {
    const scoped = createFilesTools({ ...base, allowedRoots: [root, backups], deniedPaths: [fixture("code/blocked"), fixture("whatsapp_auth")] });
    const blocked = put("code/blocked/file.txt", "no"); const external = put("outside/policy.txt", "yes");
    await assert.rejects(get("readFileContent", scoped).run({ filePath: external }), /outside allowed/);
    await assert.rejects(prepare("writeOrEditFile", { filePath: blocked, content: "bad" }, scoped), /denied/);
    const wildcard = createFilePathPolicy({ allowedRoots: "*", deniedPaths: [fixture("outside")] }, root);
    assert.throws(() => wildcard.check(external), /denied/); assert.doesNotThrow(() => wildcard.check(fixture("outside-other/file.txt")));
    assert.throws(() => wildcard.check(`${fixture("outside")}${path.sep}..${path.sep}outside-other${path.sep}file.txt`), /denied/);
    assert.equal(createFilePathPolicy({ allowedRoots: [] }, root).check instanceof Function, true);
    assert.throws(() => createFilePathPolicy({ allowedRoots: [] }, root).check(fixture("code/file")), /outside allowed/);
    const originalHome = process.env.USERPROFILE; process.env.USERPROFILE = temp;
    try {
      assert.equal(resolveFilePath("~/code/entry.ts", root), fixture("code/entry.ts")); assert.equal(resolveFilePath("~", root), temp);
      // Bare shell-folder names resolve to the owner's home, not the gateway cwd.
      fs.mkdirSync(fixture("Downloads"), { recursive: true });
      assert.equal(resolveFilePath("Downloads", root), fixture("Downloads"));
      // Windows paths are case-insensitive; the same folder may come back in either case.
      assert.equal(fs.realpathSync(resolveFilePath("downloads", root)).toLowerCase(), fs.realpathSync(fixture("Downloads")).toLowerCase());
      // A name that does not exist under home stays cwd-relative (no silent relocation).
      assert.equal(resolveFilePath("Music", root), path.resolve(root, "Music"));
    }
    finally { if (originalHome === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = originalHome; }
    assert.equal(isWithinPath("C:\\agent", "c:\\AGENT\\src\\file.ts"), true);
    assert.equal(isWithinPath("C:\\agent", "C:\\agent-old\\file.ts"), false); assert.equal(isWithinPath("C:\\agent", "D:\\agent\\file.ts"), false);
    for (const name of [".env", "credentials.json", "myCredentials.json", "credentials-old/x", "whatsapp_auth/x", "WhatsApp-Auth.json", "whatsapp.auth.backup", "whatsappauth2/x", "token.json", "nul.txt", "trailing. ", "foo:bar", "\\\\server\\x", "~someone/file", "credentials/../ok"]) assert.throws(() => resolveFilePath(name, temp), name);
  });
  await test("directory depth/result limits, filename search skips and visit budget", async () => {
    const listing = fixture("listing"); fs.mkdirSync(listing);
    put("listing/visible.txt", "yes"); put("listing/one/two/three/hidden.txt", "deep");
    for (const name of ["node_modules", ".git", "AppData", "credentials", "whatsapp_auth", "blocked"]) put(`listing/${name}/needle.txt`, "skip");
    put("listing/one/needle.txt", "found");
    const reads = createFilesTools({ ...base, allowedRoots: "*", deniedPaths: [fixture("listing/blocked")] });
    const first = JSON.parse(await get("listDirectory", reads).run({ directoryPath: listing }));
    assert.ok(first.entries.some((entry: { path: string }) => entry.path === fixture("listing/visible.txt")));
    assert.equal(first.entries.some((entry: { path: string }) => entry.path === fixture("listing/one/needle.txt")), false);
    const deep = JSON.parse(await get("listDirectory", reads).run({ directoryPath: listing, depth: 3 }));
    assert.equal(deep.entries.some((entry: { path: string }) => entry.path.endsWith("hidden.txt")), false);
    await assert.rejects(get("listDirectory", reads).run({ directoryPath: listing, depth: 4 }), /depth/);
    const search = JSON.parse(await get("searchFiles", reads).run({ directoryPath: listing, query: "*needle*.txt" }));
    assert.deepEqual(search.entries.map((entry: { path: string }) => entry.path), [fixture("listing/one/needle.txt")]);
    const broad = fixture("broad"); fs.mkdirSync(broad);
    for (let index = 0; index < 2005; index++) fs.writeFileSync(path.join(broad, `${index}.txt`), "");
    const list = JSON.parse(await get("listDirectory").run({ directoryPath: broad })); assert.equal(list.entries.length, 200); assert.equal(list.truncated, true);
    const bounded = JSON.parse(await get("searchFiles").run({ directoryPath: broad, query: "not-present" }));
    assert.equal(bounded.visited, 2000); assert.equal(bounded.truncated, true); assert.equal(bounded.entries.length, 0);
    const aborted = new AbortController(); aborted.abort(); await assert.rejects(get("listDirectory").run({ directoryPath: listing }, { signal: aborted.signal }));
    // "Which files are largest?" needs real byte sizes and a bounded size sort.
    put("sizes/small.bin", Buffer.alloc(10)); put("sizes/large.bin", Buffer.alloc(9000)); put("sizes/mid.bin", Buffer.alloc(400));
    const bySize = JSON.parse(await get("listDirectory").run({ directoryPath: fixture("sizes"), sortBy: "size", limit: 2 }));
    assert.equal(bySize.entries.length, 2); assert.match(bySize.entries[0].path, /large\.bin$/); assert.equal(bySize.entries[0].bytes, 9000);
    assert.match(bySize.entries[1].path, /mid\.bin$/); assert.equal(bySize.entries[1].bytes, 400); assert.equal(bySize.truncated, true); assert.equal(bySize.total, 3);
    const multiExt = JSON.parse(await get("searchFiles", reads).run({ rootDir: listing, query: "*", extension: "*.txt, .md" }));
    assert.ok(multiExt.entries.some((entry: { path: string }) => entry.path === fixture("listing/one/needle.txt")));
    const blankExt = JSON.parse(await get("searchFiles", reads).run({ rootDir: listing, query: "*needle*", extension: "" }));
    assert.ok(blankExt.entries.some((entry: { path: string }) => entry.path === fixture("listing/one/needle.txt")));
    await assert.rejects(get("searchFiles", reads).run({ rootDir: listing, query: "*", extension: "../bad" }), /Invalid filename extension/);
    const byName = JSON.parse(await get("listDirectory").run({ directoryPath: fixture("sizes") }));
    assert.equal(byName.entries.find((entry: { path: string }) => entry.path.endsWith("small.bin")).bytes, 10);
    await assert.rejects(get("listDirectory").run({ directoryPath: fixture("sizes"), sortBy: "date" }), /sortBy/);
    await assert.rejects(get("listDirectory").run({ directoryPath: fixture("sizes"), limit: 0 }), /limit/);
  });
  await test("UTF-8/PDF local read, output and byte limits, no mutation", async () => {
    const reads = createFilesTools({ ...base, maxBytes: undefined });
    const file = put("outside/read.txt", "z".repeat(20000)); assert.equal((await get("readFileContent", reads).run({ filePath: file })).length, 15000);
    assert.equal(fs.readFileSync(file, "utf8").length, 20000);
    const pdf = put("outside/fixture.pdf", minimalPdf("File tools PDF fixture")); assert.match(await get("readFileContent", reads).run({ filePath: pdf }), /File tools PDF fixture/);
    const invalid = put("outside/invalid.pdf", "%PDF-invalid"); await assert.rejects(get("readFileContent", reads).run({ filePath: invalid }));
    const oversized = fixture("outside/oversized.pdf"); const fd = fs.openSync(oversized, "w"); fs.ftruncateSync(fd, 25 * 1024 * 1024 + 1); fs.closeSync(fd);
    await assert.rejects(get("readFileContent", reads).run({ filePath: oversized }), /byte limit/);
    await assert.rejects(get("readFileContent").run({ filePath: file }), /byte limit/);
    await assert.rejects(get("readFileContent", reads).run({ filePath: fixture("outside/binary.txt") }));
    const abort = new AbortController(); abort.abort(); await assert.rejects(get("readFileContent", reads).run({ filePath: pdf }, { signal: abort.signal }));
  });
  await test("PDF page/output cap, abort cleanup and global deadline include hung destruction", async () => {
    const { PDFParse } = await import("pdf-parse");
    const originalGetText = PDFParse.prototype.getText; const originalDestroy = PDFParse.prototype.destroy;
    const originalNow = Date.now;
    const file = put("outside/mock.pdf", minimalPdf("fixture"));
    let destroys = 0; let calls = 0;
    PDFParse.prototype.destroy = async function () { destroys++; };
    try {
      PDFParse.prototype.getText = async function () { calls++; return { text: "x".repeat(20000), total: 9000, pages: [], getPageText: () => "" }; };
      assert.equal((await get("readFileContent").run({ filePath: file })).length, 15000); assert.equal(calls, 1); assert.equal(destroys, 1);
      const controller = new AbortController(); let began!: () => void;
      const started = new Promise<void>((resolve) => { began = resolve; });
      PDFParse.prototype.getText = async function () { began(); return new Promise<never>(() => {}); };
      const pending = get("readFileContent").run({ filePath: file }, { signal: controller.signal });
      await started; controller.abort(new Error("fixture parse cancelled"));
      await assert.rejects(pending, /fixture parse cancelled/); assert.equal(destroys, 2);
      let clock = originalNow(); Date.now = () => clock;
      PDFParse.prototype.getText = async function () { clock += 31000; return { text: "late", total: 1, pages: [], getPageText: () => "" }; };
      await assert.rejects(get("readFileContent").run({ filePath: file }), /timed out/);
      PDFParse.prototype.getText = async function () { clock += 31000; return { text: "done", total: 1, pages: [], getPageText: () => "" }; };
      PDFParse.prototype.destroy = async function () { return new Promise<void>(() => {}); };
      await assert.rejects(get("readFileContent").run({ filePath: file }), /timed out/);
    } finally { Date.now = originalNow; PDFParse.prototype.getText = originalGetText; PDFParse.prototype.destroy = originalDestroy; }
  });
  await test("links, junctions, hardlinks, denied aliases and directory roots fail closed", async () => {
    assert.equal(inspectDirectoryPath(temp).filePath, temp); assert.throws(() => inspectFilePath(temp, 4096), /regular/);
    const source = put("outside/link-source.txt", "safe"); const hard = fixture("outside/hard.txt"); fs.linkSync(source, hard);
    try { await assert.rejects(get("readFileContent").run({ filePath: hard }), /hardlinked/); await assert.rejects(prepare("writeOrEditFile", { filePath: source, content: "bad" }), /hardlinked/); }
    finally { fs.unlinkSync(hard); }
    const link = fixture("junction");
    try {
      fs.symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
      await assert.rejects(prepare("writeOrEditFile", { filePath: fixture("junction/escape.txt"), content: "bad" }), /links|junction/);
      await assert.rejects(get("listDirectory").run({ directoryPath: link }), /links|junction/);
      const deniedAlias = createFilePathPolicy({ deniedPaths: [root] }, temp); assert.throws(() => deniedAlias.check(fixture("junction/entry.ts")), /denied/);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error; console.log("SKIP junction fixture: insufficient OS privilege"); }
  });
  await test("copy/move aliases, destination backups, source stale detection and binary bytes", async () => {
    const source = put("outside/copy-source.txt", Buffer.from([0x00, 0xff, 0x01])); const target = put("outside/copied.txt", "old destination");
    const action = await prepare("copyOrMoveFile", { sourcePath: source, destinationPath: target, operation: "copy" }); assert.equal(action.approval, "whatsapp-risky");
    await action.execute(); assert.deepEqual(fs.readFileSync(target), fs.readFileSync(source)); assert.ok(backupBytes().some((bytes) => bytes.toString() === "old destination"));
    const moved = fixture("outside/moved.txt"); await (await prepare("copyOrMoveFile", { sourcePath: source, targetPath: moved, move: true })).execute();
    assert.equal(fs.existsSync(source), false); assert.deepEqual(fs.readFileSync(moved), Buffer.from([0x00, 0xff, 0x01]));
    const selfSource = put("code/move-source.txt", "self"); const selfMove = await prepare("copyOrMoveFile", { sourcePath: selfSource, destinationPath: fixture("outside/self-moved.txt"), operation: "move" }); assert.equal(selfMove.approval, "whatsapp-self");
    selfMove.release?.();
    const stale = put("outside/copy-stale.txt", "before"); const staleAction = await prepare("copyOrMoveFile", { sourcePath: stale, targetPath: fixture("outside/copy-stale-dest.txt") });
    fs.writeFileSync(stale, "after"); await assert.rejects(staleAction.execute(), /changed/); assert.equal(fs.existsSync(fixture("outside/copy-stale-dest.txt")), false);
    await assert.rejects(prepare("copyOrMoveFile", { sourcePath: moved, destinationPath: moved }), /differ/);
    await assert.rejects(prepare("copyOrMoveFile", { sourcePath: moved, destinationPath: target, targetPath: "other" }), /Conflicting/);
    await assert.rejects(prepare("copyOrMoveFile", { sourcePath: moved, destinationPath: target, operation: "copy", move: true }), /Conflicting/);
  });
  await test("destination change before commit and non-EXDEV rename errors do not fall back", async () => {
    const source = put("outside/refuse-source.txt", "source"); const target = put("outside/refuse-target.txt", "target");
    const action = await prepare("copyOrMoveFile", { sourcePath: source, destinationPath: target, operation: "move" });
    const originalRename = fs.renameSync; let calls = 0;
    fs.renameSync = (() => { calls++; throw Object.assign(new Error("fixture rename denied"), { code: "EACCES" }); }) as typeof fs.renameSync;
    try { await assert.rejects(action.execute(), /fixture rename denied/); } finally { fs.renameSync = originalRename; }
    assert.equal(calls, 1); assert.equal(fs.readFileSync(source, "utf8"), "source"); assert.equal(fs.readFileSync(target, "utf8"), "target");
    const stale = await prepare("copyOrMoveFile", { sourcePath: source, destinationPath: target }); fs.writeFileSync(target, "external");
    await assert.rejects(stale.execute(), /changed/); assert.equal(fs.readFileSync(target, "utf8"), "external");
  });
  await test("EXDEV staged fallback, target backup, source unlink and explicit partial failure", async () => {
    const source = put("outside/exdev-source.txt", "cross-volume"); const target = put("outside/exdev-target.txt", "previous");
    const originalRename = fs.renameSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === source && String(to) === target) throw Object.assign(new Error("fixture cross drive"), { code: "EXDEV" }); originalRename(from, to);
    }) as typeof fs.renameSync;
    try { await (await prepare("copyOrMoveFile", { sourcePath: source, destinationPath: target, operation: "move" })).execute(); }
    finally { fs.renameSync = originalRename; }
    assert.equal(fs.existsSync(source), false); assert.equal(fs.readFileSync(target, "utf8"), "cross-volume"); assert.ok(backupBytes().some((bytes) => bytes.toString() === "previous"));
    const partialSource = put("outside/partial-source.txt", "retained"); const partialTarget = fixture("outside/partial-target.txt");
    const originalUnlink = fs.unlinkSync; let renamed = 0;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => { if (String(from) === partialSource) { renamed++; throw Object.assign(new Error("fixture EXDEV"), { code: "EXDEV" }); } originalRename(from, to); }) as typeof fs.renameSync;
    fs.unlinkSync = ((file: fs.PathLike) => { if (String(file) === partialSource) throw Object.assign(new Error("fixture unlink denied"), { code: "EACCES" }); originalUnlink(file); }) as typeof fs.unlinkSync;
    const action = await prepare("copyOrMoveFile", { sourcePath: partialSource, destinationPath: partialTarget, operation: "move" });
    try { await assert.rejects(action.execute(), /Partial move:.*source was not removed.*Do not retry automatically/); }
    finally { fs.renameSync = originalRename; fs.unlinkSync = originalUnlink; }
    assert.equal(renamed, 1); assert.equal(fs.readFileSync(partialSource, "utf8"), "retained"); assert.equal(fs.readFileSync(partialTarget, "utf8"), "retained");
    await assert.rejects(action.execute(), /consumed/);
  });
  await test("source change after staged cross-volume publish never unlinks changed source", async () => {
    const source = put("outside/race-source.txt", "original"); const target = fixture("outside/race-target.txt"); const originalRename = fs.renameSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === source) throw Object.assign(new Error("fixture EXDEV"), { code: "EXDEV" });
      originalRename(from, to); if (String(to) === target) fs.writeFileSync(source, "changed-source");
    }) as typeof fs.renameSync;
    try { await assert.rejects((await prepare("copyOrMoveFile", { sourcePath: source, targetPath: target, move: true })).execute(), /Partial move/); }
    finally { fs.renameSync = originalRename; }
    assert.equal(fs.readFileSync(source, "utf8"), "changed-source"); assert.equal(fs.readFileSync(target, "utf8"), "original");
  });
  await test("actual distinct-volume move using only existing temporary directories when available", async () => {
    if (process.platform !== "win32") { console.log("SKIP actual two-volume test: Windows drives unavailable"); return; }
    const currentDrive = path.parse(temp).root.toLowerCase();
    const user = path.basename(process.env.USERPROFILE ?? "");
    const candidates: string[] = [];
    for (const drive of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      const volume = `${drive}:\\`;
      if (volume.toLowerCase() === currentDrive) continue;
      candidates.push(path.join(volume, "Temp"), path.join(volume, "tmp"), path.join(volume, "Windows", "Temp"));
      if (user) candidates.push(path.join(volume, "Users", user, "AppData", "Local", "Temp"));
    }
    let other: string | undefined;
    for (const candidate of candidates) {
      // Never create a parent directory or write a test file in a volume's root.
      try { if (!fs.statSync(candidate).isDirectory() || candidate === path.parse(candidate).root) continue; other = fs.mkdtempSync(path.join(candidate, "priya-files-")); cleanup.push(other); break; } catch { /* absent/unwritable candidate */ }
    }
    if (!other) { console.log("SKIP actual two-volume test: no writable existing second-volume temp directory"); return; }
    const source = put("outside/actual-volume.txt", "two volumes"); const target = path.join(other, "destination.txt");
    assert.notEqual(path.parse(source).root.toLowerCase(), path.parse(target).root.toLowerCase());
    await (await prepare("copyOrMoveFile", { sourcePath: source, destinationPath: target, operation: "move" })).execute();
    assert.equal(fs.existsSync(source), false); assert.equal(fs.readFileSync(target, "utf8"), "two volumes");
  });
  await test("Explorer reveal prepares one fixed executable/arguments without real desktop launch", async () => {
    if (process.platform !== "win32") { await assert.rejects(prepare("revealInExplorer", { filePath: fixture("outside/read.txt") }), /Windows/); return; }
    const requests: SubprocessRequest[] = [];
    const injected = createFilesTools({ ...base, runner: async (request) => { requests.push(request); return { stdout: "", stderr: "", exitCode: 0 }; } });
    const file = put("outside/reveal,space &.txt", "safe"); const action = await prepare("revealInExplorer", { filePath: file }, injected);
    assert.equal(action.approval, "whatsapp-risky"); assert.equal(requests.length, 0); assert.match(action.preview, /shell: false/);
    await action.execute(); assert.equal(requests.length, 1); assert.equal(path.isAbsolute(requests[0].executable), true);
    assert.equal(path.basename(requests[0].executable).toLowerCase(), "explorer.exe"); assert.deepEqual(requests[0].args, ["/select,", file]);
    await assert.rejects(action.execute(), /consumed/); assert.equal(requests.length, 1);
    const stale = await prepare("revealInExplorer", { filePath: file }, injected); fs.writeFileSync(file, "changed"); await assert.rejects(stale.execute(), /changed/); assert.equal(requests.length, 1);
    const dir = await prepare("revealInExplorer", { filePath: fixture("outside") }, injected); await dir.execute(); assert.deepEqual(requests[1].args, [fixture("outside")]);
  });
  await test("create_doc preserves only direct new generated exports and root policy", async () => {
    const document = await get("create_doc").run({ title: "Fixture", content: "document" }); assert.match(document, /Document saved/);
    const files = fs.readdirSync(fixture("exports")); assert.equal(files.length, 1); assert.match(fs.readFileSync(fixture(`exports/${files[0]}`), "utf8"), /^# Fixture\n\ndocument/);
    const scoped = createFilesTools({ ...base, allowedRoots: [root, backups] }); await assert.rejects(get("create_doc", scoped).run({ title: "Fixture", content: "document" }), /outside allowed/);
    const originalLink = fs.linkSync; let racedPath: string | undefined;
    fs.linkSync = ((from: fs.PathLike, to: fs.PathLike) => { racedPath = String(to); fs.writeFileSync(to, "concurrent original"); originalLink(from, to); }) as typeof fs.linkSync;
    try { await assert.rejects(get("create_doc").run({ title: "Race", content: "must not replace" })); } finally { fs.linkSync = originalLink; }
    assert.ok(racedPath); assert.equal(fs.readFileSync(racedPath, "utf8"), "concurrent original");
  });
  console.log(`PASS files: ${passed} fixture suites; no owner files or live desktop operations`);
} finally {
  for (const directory of cleanup.reverse()) fs.rmSync(directory, { recursive: true, force: true });
}
