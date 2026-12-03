import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { dataRoot, backupsRoot } from "./config.js";
import { MemoryStore } from "./memory.js";
import { overlapScore, tokens } from "./extract.js";

export interface ConsolidationResult {
  merged: number;
  archived: number;
  backupPath: string | null;
}

const MERGE_THRESHOLD = 0.7;
const STALE_EPISODE_DAYS = 90;
const BACKUP_KEEP_DAYS = 14;
function copyDir(src: string, dest: string): void {
  if (fs.lstatSync(src).isSymbolicLink()) throw new Error(`cannot back up linked directory: ${src}`);
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
    else throw new Error(`cannot back up linked or special file: ${s}`);
  }
}

/**
 * Phase 6 nightly consolidation — memory that stays clean for years:
 *  1. merge near-duplicate facts (higher importance wins, loser kept as history)
 *  2. archive never-recalled chat episodes older than 90 days (kept, out of recall)
 *  3. checkpoint + back up data/ (db + exports), prune backups older than 14 days
 */
export function consolidateMemory(memory: MemoryStore, log: (msg: string) => void): ConsolidationResult {
  // 1. Merge near-duplicate facts (same category only).
  const active = memory.listActive(500);
  const mergedIds = new Set<number>();
  let merged = 0;
  for (let i = 0; i < active.length; i++) {
    const a = active[i];
    if (mergedIds.has(a.id)) continue;
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j];
      if (mergedIds.has(b.id) || b.category !== a.category) continue;
      if (overlapScore(tokens(a.fact), tokens(b.fact)) < MERGE_THRESHOLD) continue;
      // Winner = higher importance; tie → the more recently updated one.
      const aWins =
        a.importance > b.importance ||
        (a.importance === b.importance && a.updated_at >= b.updated_at);
      const loser = aWins ? b : a;
      const winner = aWins ? a : b;
      if (memory.supersedeBy(loser.id, winner.id)) {
        mergedIds.add(loser.id);
        merged++;
        log(`merged: "${loser.fact.slice(0, 50)}" → "${winner.fact.slice(0, 50)}"`);
        if (loser.id === a.id) break;
      }
    }
  }

  // 2. Archive stale never-recalled episodes (history kept, recall shrinks).
  const archived = memory.archiveStaleEpisodes(STALE_EPISODE_DAYS);
  if (archived > 0) log(`archived ${archived} never-recalled episode(s) older than ${STALE_EPISODE_DAYS} days`);

  // Publish only complete snapshots; a failed repeat must leave today's previous backup intact.
  let backupPath: string | null = null;
  let staging: string | null = null;
  let previous: string | null = null;
  try {
    memory.checkpoint();
    const today = new Date().toISOString().slice(0, 10);
    const destination = path.join(backupsRoot, today);
    fs.mkdirSync(backupsRoot, { recursive: true });
    staging = path.join(backupsRoot, `.${today}-${randomUUID()}.tmp`);
    fs.mkdirSync(staging);
    const dbFile = path.join(dataRoot, "priya.db");
    if (!fs.lstatSync(dbFile).isFile()) throw new Error("memory database is not a regular file");
    fs.copyFileSync(dbFile, path.join(staging, "priya.db"));
    for (const name of ["exports", "documents"]) {
      const source = path.join(dataRoot, name);
      if (fs.existsSync(source)) copyDir(source, path.join(staging, name));
      else fs.mkdirSync(path.join(staging, name));
    }
    if (fs.existsSync(destination)) {
      previous = path.join(backupsRoot, `.${today}-${randomUUID()}.previous`);
      fs.renameSync(destination, previous);
    }
    try {
      fs.renameSync(staging, destination);
      staging = null;
    } catch (err) {
      if (previous) {
        fs.renameSync(previous, destination);
        previous = null;
      }
      throw err;
    }
    backupPath = destination;
    log(`backup: ${backupPath}`);
  } catch (err) {
    log(`backup failed: ${(err as Error).message}`);
  } finally {
    for (const temporary of [staging, backupPath ? previous : null]) {
      if (!temporary) continue;
      try { fs.rmSync(temporary, { recursive: true, force: true }); }
      catch (err) { log(`backup cleanup failed: ${(err as Error).message}`); }
    }
  }

  if (backupPath) {
    try {
      for (const entry of fs.readdirSync(backupsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
        const stamp = Date.parse(entry.name);
        if (Number.isFinite(stamp) && Date.now() - stamp > BACKUP_KEEP_DAYS * 86_400_000) {
          fs.rmSync(path.join(backupsRoot, entry.name), { recursive: true, force: true });
          log(`pruned old backup ${entry.name}`);
        }
      }
    } catch (err) {
      log(`backup pruning failed: ${(err as Error).message}`);
    }
  }

  return { merged, archived, backupPath };
}
