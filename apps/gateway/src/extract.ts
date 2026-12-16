import { readFileSync } from "node:fs";
import { config, root } from "./config.js";
import { streamChat } from "./ollama.js";
import { CATEGORIES, MemoryStore, type FactRow } from "./memory.js";

const extractorPrompt = readFileSync(`${root}/prompts/extractor.md`, "utf8");

/** JSON schema handed to Ollama's structured output — grammar-constrained, so the model cannot emit malformed JSON. */
const FACT_SCHEMA = {
  type: "object",
  properties: {
    facts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          category: { type: "string", enum: [...CATEGORIES] },
          fact: { type: "string" },
          importance: { type: "number" },
          confidence: { type: "number" },
          supersedes: { type: "integer" },
        },
        required: ["category", "fact", "importance", "confidence"],
      },
    },
  },
  required: ["facts"],
} as const;

export interface Exchange {
  user: string;
  assistant: string;
}

export interface ExtractionResult {
  added: FactRow[];
  superseded: number;
  skipped: number;
}

export type ReviewCommit = <T>(write: () => T) => T | undefined;

export interface ReviewWriteOptions {
  canWrite?: () => boolean;
  commit?: ReviewCommit;
}

interface Candidate {
  category?: string;
  fact?: string;
  importance?: number;
  confidence?: number;
  supersedes?: number;
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

const stem = (w: string): string => (w.length > 4 ? w.replace(/(ing|ed|ly|s)$/, "") : w);

/** Token set with light stemming — used for near-duplicate detection. */
export const tokens = (s: string): Set<string> =>
  new Set(
    norm(s)
      .split(" ")
      .filter((w) => w.length > 2)
      .map(stem),
  );

/**
 * Duplicate score: the better of Jaccard overlap (rephrasing) and containment
 * (a candidate that is mostly a subset of a known fact). Both catch what the
 * extractor actually does in practice: rephrase or split one fact into two.
 */
export function overlapScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  const jaccard = inter / (a.size + b.size - inter);
  const containment = inter / a.size;
  return Math.max(jaccard, containment);
}

const DUPE_THRESHOLD = 0.75;

/**
 * Phase 3 growth loop: run the extractor over queued exchanges and apply the
 * keep/drop rules. Runs AFTER chatting (idle timer), never while replying.
 */
export async function extractAndStore(
  memory: MemoryStore,
  exchanges: Exchange[],
  log: (msg: string) => void,
  options: ReviewWriteOptions = {},
): Promise<ExtractionResult> {
  const empty = (): ExtractionResult => ({ added: [], superseded: 0, skipped: 0 });
  if (exchanges.length === 0 || options.canWrite?.() === false) return empty();
  const convo = exchanges
    .map((e) => `Owner said: ${e.user}\nPriya replied: ${e.assistant}`)
    .join("\n---\n");
  const existing = config.extractSupersede ? memory.listActive(30) : [];
  const existingList =
    existing.map((f) => `${f.id}. [${f.category}] ${f.fact}`).join("\n") || "(none)";
  const existingById = new Map(existing.map((f) => [f.id, f]));

  const messages = [
    { role: "system" as const, content: extractorPrompt },
    {
      role: "user" as const,
      content: config.extractSupersede
        ? `Existing facts (id. [category] fact):\n${existingList}\n\nConversation:\n${convo}`
        : `Extract ONLY new durable facts stated by the Owner in this conversation (return {"facts": []} if none):\n\nConversation:\n${convo}`,
    },
  ];

  let raw = "";
  const stats = await streamChat(
    messages,
    { onDelta: (t) => (raw += t) },
    { format: FACT_SCHEMA, think: config.extractThink },
  );
  log(`extractor call: ${stats.evalTokens} tok @ ${stats.evalTps} tok/s`);

  let candidates: Candidate[];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { facts?: unknown }).facts)) {
      throw new Error("expected a facts array");
    }
    candidates = (parsed as { facts: unknown[] }).facts.filter(
      (c): c is Candidate => c !== null && typeof c === "object" && !Array.isArray(c),
    );
  } catch {
    throw new Error("extractor returned invalid structured output");
  }
  if (options.canWrite?.() === false) return empty();

  const apply = (): ExtractionResult => {
    if (options.canWrite?.() === false) return empty();
    const known = memory
      .listActive(500)
      .map((f) => ({ category: f.category, fact: f.fact, tokens: tokens(f.fact) }));
    const added: FactRow[] = [];
    let superseded = 0;
    let skipped = 0;
    const sourceChat = exchanges[0].user.slice(0, 140);

    for (const c of candidates.slice(0, 6)) {
      const fact = typeof c.fact === "string" ? c.fact.trim() : "";
      const importance = Number(c.importance ?? 0);
      const confidence = Number(c.confidence ?? 0);
      const category = String(c.category ?? "").trim();

      if (!fact || fact.length > 300) {
        skipped++;
        log("skip: malformed fact text");
        continue;
      }
      if (!Number.isFinite(importance) || !Number.isFinite(confidence) || importance < 0.6 || confidence < 0.5) {
        skipped++;
        log(`skip (score): "${fact.slice(0, 50)}" imp=${importance.toFixed(2)} conf=${confidence.toFixed(2)}`);
        continue;
      }
      if (!CATEGORIES.includes(category as (typeof CATEGORIES)[number])) {
        skipped++;
        log(`skip (category): "${category}"`);
        continue;
      }
      const candTokens = tokens(fact);
      const dupe = known.find(
        (k) => k.category === category && overlapScore(k.tokens, candTokens) >= DUPE_THRESHOLD,
      );
      if (dupe) {
        skipped++;
        log(`skip (near-duplicate of "${dupe.fact.slice(0, 50)}")`);
        continue;
      }

      const sid = Number(c.supersedes);
      // Only facts shown to the model can be superseded, and their current state wins.
      const target = Number.isSafeInteger(sid) && existingById.has(sid) ? memory.get(sid) : null;
      if (target && !config.extractSupersede) {
        log(`extractor suggested supersede of ${sid} — ignored (EXTRACT_SUPERSEDE=false)`);
      } else if (target && target.category !== category) {
        log(`rejected supersedes ${sid}: category "${category}" ≠ target "${target.category}"`);
      } else if (target && target.superseded_by === null) {
        const r = memory.supersede(
          sid,
          { fact, category, importance: clamp01(importance), confidence: clamp01(confidence) },
          { source: "extracted", sourceChat },
        );
        added.push(r.replacement);
        superseded++;
        known.push({ category, fact, tokens: candTokens });
        log(`superseded fact ${sid} → "${fact.slice(0, 50)}"`);
        continue;
      }
      added.push(
        memory.create({
          category,
          fact,
          importance: clamp01(importance),
          confidence: clamp01(confidence),
          source: "extracted",
          sourceChat,
        }),
      );
      known.push({ category, fact, tokens: candTokens });
      log(`stored: [${category}] "${fact.slice(0, 60)}" (imp ${importance.toFixed(2)}, conf ${confidence.toFixed(2)})`);
    }
    return { added, superseded, skipped };
  };

  // The worker's commit adds the durable stage marker to this same transaction.
  return (options.commit ? options.commit(apply) : memory.transaction(apply)) ?? empty();
}
