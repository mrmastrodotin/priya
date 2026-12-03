// STOP the gateway first. npm run restore -- [YYYY-MM-DD] [--to D:/somewhere]
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataRoot, backupsRoot } from "../src/config.ts";

function parseArgs(args) {
  let date;
  let target;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--to" && target === undefined) {
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error("--to requires a destination directory");
      target = path.resolve(args[++i]);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(args[i]) && date === undefined) {
      date = args[i];
    } else {
      throw new Error("usage: npm run restore -- [YYYY-MM-DD] [--to DIRECTORY]");
    }
  }
  return { date, target };
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function copyDirectory(source, destination) {
  if (!fs.lstatSync(source).isDirectory() || fs.lstatSync(source).isSymbolicLink()) {
    throw new Error(`backup directory is not a regular directory: ${source}`);
  }
  fs.mkdirSync(destination);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyDirectory(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
    else throw new Error(`backup contains a linked or special file: ${from}`);
  }
}

function relocateDocuments(database, stagedDocuments, restoredDocuments) {
  const db = new DatabaseSync(database);
  try {
    // Keep the prepared copy self-contained before publishing its database file.
    db.prepare("PRAGMA journal_mode = DELETE").get();
    const hasDocuments = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name = ?")
      .get("table", "documents");
    if (!hasDocuments) return 0;
    const rows = db.prepare("SELECT id, file FROM documents").all();
    const update = db.prepare("UPDATE documents SET file = ? WHERE id = ?");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        const stored = String(row.file).replace(/\\/g, "/");
        const marker = stored.toLowerCase().lastIndexOf("/documents/");
        const relative = marker >= 0 ? stored.slice(marker + "/documents/".length) : path.posix.basename(stored);
        const staged = path.resolve(stagedDocuments, relative);
        if (!relative || !contains(stagedDocuments, staged) || !fs.existsSync(staged) || !fs.lstatSync(staged).isFile()) {
          throw new Error(`backup is missing the original for document #${row.id}; restore cancelled`);
        }
        update.run(path.resolve(restoredDocuments, relative), row.id);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return rows.length;
  } finally {
    db.close();
  }
}

function restore() {
  const { date, target } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(backupsRoot)) throw new Error("no backups folder — run npm run nightly first");
  const available = fs.readdirSync(backupsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
    .map((entry) => entry.name).sort();
  if (available.length === 0) throw new Error("no backups found");
  const backupDate = date ?? available.at(-1);
  const source = path.join(backupsRoot, backupDate);
  const sourceDatabase = path.join(source, "priya.db");
  if (!fs.existsSync(sourceDatabase) || !fs.lstatSync(sourceDatabase).isFile()) {
    throw new Error(`backup ${backupDate} has no regular priya.db`);
  }
  const destination = target ?? dataRoot;
  if (contains(source, destination) || contains(destination, source)) {
    throw new Error("restore destination must not overlap the selected backup");
  }
  if (fs.existsSync(destination) && fs.lstatSync(destination).isSymbolicLink()) {
    throw new Error("restore destination must not be a linked directory");
  }
  console.log(`restore: backup ${backupDate} → ${destination}`);
  if (!target) console.log("Make sure the gateway is STOPPED (Ctrl+C) before restoring.");
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(destination), ".priya-restore-"));
  const rollback = path.join(staging, "previous");
  fs.mkdirSync(rollback);
  const moved = [];
  const installed = [];
  let retainRollback = false;
  try {
    fs.copyFileSync(sourceDatabase, path.join(staging, "priya.db"));
    for (const name of ["exports", "documents"]) {
      if (fs.existsSync(path.join(source, name))) copyDirectory(path.join(source, name), path.join(staging, name));
      else fs.mkdirSync(path.join(staging, name));
    }
    const relocated = relocateDocuments(path.join(staging, "priya.db"), path.join(staging, "documents"), path.join(destination, "documents"));
    fs.mkdirSync(destination, { recursive: true });
    try {
      // Old WAL files belong to the previous database, never the restored copy.
      for (const name of ["priya.db", "priya.db-wal", "priya.db-shm", "priya.db-journal", "exports", "documents"]) {
        const current = path.join(destination, name);
        if (fs.existsSync(current)) {
          fs.renameSync(current, path.join(rollback, name));
          moved.push(name);
        }
      }
      for (const name of ["priya.db", "exports", "documents"]) {
        fs.renameSync(path.join(staging, name), path.join(destination, name));
        installed.push(name);
      }
    } catch (err) {
      try {
        for (const name of installed.reverse()) fs.rmSync(path.join(destination, name), { recursive: true, force: true });
        for (const name of moved.reverse()) fs.renameSync(path.join(rollback, name), path.join(destination, name));
      } catch (rollbackError) {
        retainRollback = true;
        throw new Error(`restore failed: ${err.message}; rollback failed: ${rollbackError.message}; previous files kept at ${rollback}`);
      }
      throw err;
    }
    console.log(`done — Priya's memory is now as of ${backupDate}; ${relocated} document path(s) restored${target ? " (restored to explicit destination)" : ""}`);
  } finally {
    if (!retainRollback) fs.rmSync(staging, { recursive: true, force: true });
  }
}

try {
  restore();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
