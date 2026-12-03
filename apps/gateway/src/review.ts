import { config } from "./config.js";
import { extractAndStore, type ExtractionResult, type ReviewCommit, type ReviewWriteOptions } from "./extract.js";
import { writeEpisode } from "./diary.js";
import type { MemoryStore } from "./memory.js";

type ReviewRow = ReturnType<MemoryStore["pendingReviews"]>[number];
type ReviewStage = "facts" | "episode";

export interface ReviewResult {
  sessionKey: string;
  ids: number[];
  extraction: ExtractionResult | null;
  episode: { id: number; summary: string } | null;
}

export interface ReviewWorkerOptions {
  idleMs?: number;
  retryMs?: number;
  pollMs?: number;
  batchSize?: number;
  isBusy?: () => boolean;
  extract?: typeof extractAndStore;
  episode?: typeof writeEpisode;
}

export interface ReviewWorker {
  start(): void;
  recover(): void;
  enqueue(idOrSession: number | string, notify?: (result: ReviewResult) => void): void;
  schedule(sessionKey: string, notify?: (result: ReviewResult) => void): void;
  cancel(sessionKey: string): void;
  setPaused(paused: boolean): void;
  shutdown(): Promise<void>;
}

/** Raw exchanges live in SQLite; timers only decide when to attempt each stage. */
export function createReviewWorker(
  memory: MemoryStore,
  log: (msg: string) => void,
  options: ReviewWorkerOptions = {},
): ReviewWorker {
  const idleMs = Math.max(0, options.idleMs ?? config.extractIdleMs);
  const retryMs = Math.max(1, options.retryMs ?? 30_000);
  const pollMs = Math.max(1, options.pollMs ?? 1_000);
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 8));
  const extract = options.extract ?? extractAndStore;
  const episode = options.episode ?? writeEpisode;
  const due = new Map<string, number>();
  const notifications = new Map<string, (result: ReviewResult) => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let started = false;
  let stopped = false;
  let paused = false;
  let running = false;

  const blocked = (): boolean => stopped || paused || options.isBusy?.() === true;
  const rowsFor = (ids: number[], sessionKey: string): ReviewRow[] => {
    const wanted = new Set(ids);
    return memory.pendingReviews(sessionKey).filter((row) => wanted.has(row.id));
  };
  const done = (row: ReviewRow, stage: ReviewStage): boolean =>
    stage === "facts" ? Boolean(row.facts_done) : Boolean(row.episode_done);

  async function processBatch(batch: ReviewRow[]): Promise<void> {
    const sessionKey = batch[0].session_key;
    const ids = batch.map((row) => row.id);
    const exchanges = batch.map(({ user, assistant }) => ({ user, assistant }));
    const canWrite = (): boolean =>
      !blocked() && (due.get(sessionKey) ?? 0) <= Date.now() && memory.reviewExists(ids);
    const writeOptions = (stage: ReviewStage): ReviewWriteOptions => {
      const commit: ReviewCommit = (write) => memory.transaction(() => {
        if (!canWrite()) return undefined;
        const current = rowsFor(ids, sessionKey);
        if (current.length !== ids.length || current.some((row) => done(row, stage))) return undefined;
        const result = write();
        memory.markReviewStage(ids, stage);
        return result;
      });
      return { canWrite, commit };
    };

    let extraction: ExtractionResult | null = null;
    let diaryEntry: { id: number; summary: string } | null = null;
    try {
      if (!batch[0].facts_done) {
        extraction = await extract(memory, exchanges, log, writeOptions("facts"));
      }
      if (!canWrite()) return;
      const afterFacts = rowsFor(ids, sessionKey);
      if (afterFacts.length !== ids.length || afterFacts.some((row) => !row.facts_done)) return;
      if (afterFacts.every((row) => !row.episode_done)) {
        diaryEntry = await episode(memory, exchanges, log, writeOptions("episode"));
      }
      const finished = memory.transaction(() => {
        if (!canWrite()) return false;
        const current = rowsFor(ids, sessionKey);
        if (current.length !== ids.length || current.some((row) => !row.facts_done || !row.episode_done)) {
          return false;
        }
        memory.finishReviews(ids);
        return true;
      });
      if (finished) {
        log(`review: completed ${ids.length} exchange(s)`);
        try {
          notifications.get(sessionKey)?.({ sessionKey, ids, extraction, episode: diaryEntry });
        } catch (err) {
          log(`review notification failed: ${(err as Error).message}`);
        }
        if (memory.pendingReviews(sessionKey).length === 0) {
          due.delete(sessionKey);
          notifications.delete(sessionKey);
        }
      }
    } catch (err) {
      if (stopped || !memory.reviewExists(ids)) return;
      due.set(sessionKey, Math.max(due.get(sessionKey) ?? 0, Date.now() + retryMs));
      log(`review: retained ${ids.length} exchange(s) for retry: ${(err as Error).message}`);
    }
  }

  async function poll(): Promise<void> {
    if (!started || running || blocked()) return;
    running = true;
    try {
      const pending = memory.pendingReviews();
      const now = Date.now();
      const first = pending.find((row) => (due.get(row.session_key) ?? 0) <= now);
      if (!first) return;
      // Keep each batch's stage flags uniform so a recovered episode never includes new exchanges.
      const batch = pending.filter((row) =>
        row.session_key === first.session_key &&
        Boolean(row.facts_done) === Boolean(first.facts_done) &&
        Boolean(row.episode_done) === Boolean(first.episode_done),
      ).slice(0, batchSize);
      await processBatch(batch);
    } catch (err) {
      log(`review polling failed: ${(err as Error).message}`);
    } finally {
      running = false;
    }
  }

  const start = (): void => {
    if (started || stopped) return;
    started = true;
    timer = setInterval(() => { void poll(); }, pollMs);
    timer.unref();
    void poll();
  };
  const enqueue = (idOrSession: number | string, notify?: (result: ReviewResult) => void): void => {
    if (stopped) return;
    const sessionKey = typeof idOrSession === "string" ? idOrSession :
      memory.pendingReviews().find((row) => row.id === idOrSession)?.session_key;
    if (sessionKey === undefined) return;
    due.set(sessionKey, Date.now() + idleMs);
    if (notify) notifications.set(sessionKey, notify);
  };

  return {
    start,
    recover: start,
    enqueue,
    schedule: enqueue,
    cancel(sessionKey) {
      memory.cancelReviews(sessionKey);
      due.delete(sessionKey);
      notifications.delete(sessionKey);
    },
    setPaused(value) {
      paused = value;
      if (!paused) void poll();
    },
    shutdown() {
      // Do not wait for a remote request; its eventual commit observes stopped.
      stopped = true;
      started = false;
      if (timer) clearInterval(timer);
      timer = null;
      notifications.clear();
      return Promise.resolve();
    },
  };
}
