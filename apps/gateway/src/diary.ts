import { readFileSync } from "node:fs";
import { config, root } from "./config.js";
import { streamChat } from "./ollama.js";
import { embedText } from "./embeddings.js";
import type { MemoryStore } from "./memory.js";
import type { Exchange, ReviewWriteOptions } from "./extract.js";

const diaryPrompt = readFileSync(`${root}/prompts/diary.md`, "utf8");

const DIARY_SCHEMA = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
} as const;

export interface EpisodeRecall {
  id: number;
  summary: string;
  dateLabel: string;
  sim: number;
}

/** Idle-only diary writing. The review worker atomically commits the entry and its stage marker. */
export async function writeEpisode(
  memory: MemoryStore,
  exchanges: Exchange[],
  log: (msg: string) => void,
  options: ReviewWriteOptions = {},
): Promise<{ id: number; summary: string } | null> {
  if (options.canWrite?.() === false) return null;
  const commit = <T>(write: () => T): T | undefined =>
    options.commit ? options.commit(write) : memory.transaction(() => options.canWrite?.() === false ? undefined : write());
  if (!exchanges.length) {
    commit(() => null);
    return null;
  }
  const convo = exchanges.map((exchange) => `Owner said: ${exchange.user}\nPriya replied: ${exchange.assistant}`).join("\n---\n");
  let raw = "";
  const stats = await streamChat(
    [{ role: "system" as const, content: diaryPrompt }, { role: "user" as const, content: convo }],
    { onDelta: (text) => (raw += text) },
    { format: DIARY_SCHEMA, think: config.extractThink },
  );
  if (options.canWrite?.() === false) return null;
  let summary: string;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { summary?: unknown }).summary !== "string") {
      throw new Error("expected a summary string");
    }
    summary = (parsed as { summary: string }).summary.trim().slice(0, 400);
  } catch {
    throw new Error("diary returned invalid structured output");
  }
  if (!summary) {
    commit(() => null);
    log("diary: empty summary, nothing written");
    return null;
  }
  const model = config.embedModel;
  const embedding = await embedText(summary, { model });
  if (options.canWrite?.() === false) return null;
  const result = commit(() => {
    const id = memory.addEpisode({ summary, embedding, embeddingModel: model, sourceChat: exchanges[0].user.slice(0, 140), kind: "chat" });
    return { id, summary };
  });
  if (!result) return null;
  log(`diary: episode #${result.id} "${summary.slice(0, 60)}" (${stats.evalTokens} tok @ ${stats.evalTps} tok/s)`);
  return result;
}

/** Hybrid, model-validated recall. Recency cannot turn an unrelated episode into a match. */
export function recallEpisodes(
  memory: MemoryStore,
  queryText: string,
  query: Float32Array | null,
  k: number,
  minScore: number,
  model?: string,
): EpisodeRecall[] {
  const candidates = memory.episodeCandidates(queryText, query, Math.max(12, k * 4), model);
  const dateLabel = (iso: string): string => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  const now = Date.now();
  const halfLife = Math.max(1, config.recallHalfLifeDays);
  const result = candidates.map((candidate) => {
    const ageDays = Math.max(0, (now - Date.parse(candidate.created_at)) / 86_400_000);
    const recency = Number.isFinite(ageDays) ? Math.exp(-Math.LN2 * ageDays / halfLife) : 0;
    const relevance = candidate.embedding && query ? 0.65 * Math.max(0, candidate.sim) + 0.35 * candidate.kw : candidate.kw;
    const score = relevance * (0.75 + 0.25 * recency);
    return { id: candidate.id, summary: candidate.summary, dateLabel: dateLabel(candidate.created_at), sim: score };
  }).filter((episode) => episode.sim > 0 && episode.sim >= minScore)
    .sort((a, b) => b.sim - a.sim || a.id - b.id).slice(0, Math.max(0, Math.floor(k)));
  if (result.length) memory.markEpisodesRecalled(result.map((episode) => episode.id));
  return result;
}
