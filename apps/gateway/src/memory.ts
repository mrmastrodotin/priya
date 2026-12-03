import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { getLoadablePath } from "sqlite-vec";
import { config } from "./config.js";
import { cosine, embedText, embeddingMetadata, validateEmbedding } from "./embeddings.js";

export const CATEGORIES = ["profile", "interest", "study", "doing", "like", "routine", "goal"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface FactRow {
  id: number;
  category: string;
  fact: string;
  confidence: number;
  importance: number;
  source: string;
  /** First words of the chat that produced this fact (extracted facts only). */
  source_chat: string | null;
  superseded_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface FactInput {
  category?: string;
  fact?: string;
  importance?: number;
  confidence?: number;
  source?: string;
  sourceChat?: string;
}

export interface SearchScore { sim: number; kw: number; score: number; exact?: boolean }
export interface FactCandidate extends FactRow, SearchScore {}
export interface KnowledgeCandidate extends SearchScore {
  id: number;
  topic: string;
  note: string;
  sources: string | null;
  learned_at: string;
}
export interface DocumentMetadata {
  warnings?: string[];
  ocr?: boolean;
  totalChunks?: number;
  conversionStatus?: string;
}
export interface DocCandidate extends SearchScore {
  id: number;
  name: string;
  docId: number;
  index: number;
  text: string;
  embedding: Float32Array | null;
  embeddingModel: string | null;
  embeddingDimensions: number | null;
  metadata: DocumentMetadata;
}
export interface ReviewRow {
  id: number;
  session_key: string;
  user: string;
  assistant: string;
  facts_done: number;
  episode_done: number;
}
export interface EpisodeCandidate extends SearchScore {
  id: number;
  summary: string;
  embedding: Float32Array | null;
  created_at: string;
}
export interface IndexPendingOptions {
  limit?: number;
  model?: string;
  /** Test/maintenance injection; no embedding calls happen in synchronous recall. */
  embed?: (text: string, model: string) => Promise<Float32Array>;
}
export interface IndexPendingResult { indexed: number; skipped: number; failed: number }
export interface EmbeddingIndexStatus {
  kind: EmbeddingRepairCandidate["kind"];
  total: number;
  valid: number;
  pending: number;
  unknownModel: number;
  incompatibleModel: number;
  invalid: number;
}

export interface EmbeddingRepairCandidate {
  kind: "fact" | "knowledge" | "episode" | "doc_chunk";
  id: number;
  text: string;
  embeddingModel: string | null;
  embeddingDimensions: number | null;
}

type Row = Record<string, unknown>;
const clamp01 = (n: unknown): number => {
  const v = Number(n);
  if (!Number.isFinite(v)) throw new Error("importance/confidence must be a number");
  return Math.min(1, Math.max(0, v));
};
const boundedLimit = (n: number, max = 500): number =>
  Number.isFinite(n) ? Math.min(max, Math.max(0, Math.floor(n))) : 0;
const textHash = (text: string): string => createHash("sha256").update(text).digest("hex");
const vectorBuffer = (vector: Float32Array): Buffer =>
  Buffer.from(vector.buffer as ArrayBuffer, vector.byteOffset, vector.byteLength);
const STOP_WORDS = new Set("a an the and or to of in on at for from with is are was were be been this that these those it i me my you your we our please tell about what how do does did can could would should".split(" "));
const termsFor = (text: string): string[] => [...new Set(
  (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((term) => !STOP_WORDS.has(term)),
)].slice(0, 24);
const matchText = (terms: string[], text: string): number => {
  if (!terms.length) return 0;
  const tokens = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  return terms.filter((term) => tokens.has(term)).length / terms.length;
};
const rankedScore = (sim: number, kw: number, exact = false): SearchScore => ({
  sim,
  kw,
  exact,
  score: 0.65 * Math.max(0, sim) + 0.35 * kw,
});
const identifierTokens = (text: string): string[] =>
  (text.match(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu) ?? []).map((token) => token.toLowerCase());
const wordPhrase = (text: string): string => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
const containsPhrase = (text: string, phrase: string): boolean =>
  phrase.length > 0 && ` ${wordPhrase(text)} `.includes(` ${wordPhrase(phrase)} `);

/** Literal IDs/quoted phrases are constraints, not fuzzy semantic hints. */
const queryLiteralMatch = (query: string): ((text: string) => { allowed: boolean; exact: boolean }) => {
  const identifiers = identifierTokens(query).filter((token) =>
    /\p{L}/u.test(token) && /\p{N}/u.test(token) || /\p{N}/u.test(token) && /[-_./]/.test(token));
  const phrases = [...query.matchAll(/["“]([^"“”]+)["”]/gu)].map((match) => match[1].trim()).filter(Boolean);
  const queryWords = wordPhrase(query);
  const strict = identifiers.length > 0 || phrases.length > 0;
  return (text) => {
    const tokens = new Set(identifierTokens(text));
    const allowed = identifiers.every((identifier) => tokens.has(identifier)) && phrases.every((phrase) => containsPhrase(text, phrase));
    return { allowed, exact: strict ? allowed : termsFor(query).length > 1 && containsPhrase(text, queryWords) };
  };
};
const exactFirst = (a: SearchScore, b: SearchScore): number => Number(b.exact ?? false) - Number(a.exact ?? false);
const uniqueText = <T>(rows: T[], key: (row: T) => string): T[] => {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const value = key(row);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
};

export class MemoryStore {
  private db: DatabaseSync;
  private transactionDepth = 0;
  private savepointSequence = 0;
  private closed = false;
  private indexing: Promise<IndexPendingResult> | null = null;
  /** sqlite-vec loaded? (false → semantic recall uses the validated cosine scan). */
  vecAvailable = false;
  ftsAvailable = false;
  factsFts = false;
  knowledgeFts = false;
  docChunksFts = false;
  strategyFts = false;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath, { allowExtension: true });
    try {
      this.db.prepare("PRAGMA journal_mode = WAL").run();
      this.db.prepare("PRAGMA busy_timeout = 5000").run();
      try {
        this.db.loadExtension(getLoadablePath());
        this.vecAvailable = true;
      } catch {
        /* Optional extension; valid vectors are still searchable in-node. */
      }
      this.transaction(() => {
        this.db.prepare(`CREATE TABLE IF NOT EXISTS facts (
          id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, fact TEXT NOT NULL,
          confidence REAL NOT NULL DEFAULT 0.9, importance REAL NOT NULL DEFAULT 0.8,
          source TEXT NOT NULL DEFAULT 'owner', source_chat TEXT, superseded_by INTEGER,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          embedding BLOB, embedding_model TEXT, embedding_dimensions INTEGER, embedding_text_hash TEXT
        )`).run();
        this.db.prepare(`CREATE TABLE IF NOT EXISTS episodes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, summary TEXT NOT NULL, embedding BLOB,
          kind TEXT NOT NULL DEFAULT 'chat', source_chat TEXT, created_at TEXT NOT NULL,
          vec_rowid INTEGER, recall_count INTEGER NOT NULL DEFAULT 0,
          embedding_model TEXT, embedding_dimensions INTEGER, embedding_text_hash TEXT
        )`).run();
        this.db.prepare(`CREATE TABLE IF NOT EXISTS knowledge (
          id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, note TEXT NOT NULL,
          sources TEXT, learned_at TEXT NOT NULL, embedding BLOB,
          embedding_model TEXT, embedding_dimensions INTEGER, embedding_text_hash TEXT
        )`).run();
        this.db.prepare(`CREATE TABLE IF NOT EXISTS reminders (
          id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, due_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL
        )`).run();
        this.db.prepare(`CREATE TABLE IF NOT EXISTS documents (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, file TEXT NOT NULL,
          chunks INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, metadata TEXT
        )`).run();
        this.db.prepare(`CREATE TABLE IF NOT EXISTS doc_chunks (
          id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id INTEGER NOT NULL, chunk_index INTEGER NOT NULL,
          text TEXT NOT NULL, embedding BLOB,
          embedding_model TEXT, embedding_dimensions INTEGER, embedding_text_hash TEXT
        )`).run();
        this.db.prepare(`CREATE TABLE IF NOT EXISTS strategies (
          id INTEGER PRIMARY KEY AUTOINCREMENT, trigger TEXT NOT NULL, body TEXT NOT NULL,
          category TEXT, source TEXT NOT NULL DEFAULT 'learned',
          success_count INTEGER NOT NULL DEFAULT 0, fail_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, last_used_at TEXT,
          embedding BLOB, embedding_model TEXT, embedding_dimensions INTEGER, embedding_text_hash TEXT
        )`).run();
        this.db.prepare(`CREATE TABLE IF NOT EXISTS memory_reviews (
          id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL,
          user TEXT NOT NULL, assistant TEXT NOT NULL,
          facts_done INTEGER NOT NULL DEFAULT 0, episode_done INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        )`).run();
        this.migrateColumns();
        this.db.prepare("CREATE INDEX IF NOT EXISTS memory_reviews_session ON memory_reviews(session_key, id)").run();
        this.db.prepare("CREATE INDEX IF NOT EXISTS doc_chunks_document ON doc_chunks(doc_id, chunk_index)").run();
        try {
          if (this.vecAvailable) this.db.prepare("CREATE VIRTUAL TABLE IF NOT EXISTS vec_episodes USING vec0(embedding float[384])").run();
        } catch {
          this.vecAvailable = false;
        }
        try {
          this.db.prepare("CREATE VIRTUAL TABLE IF NOT EXISTS fts_facts USING fts5(category, fact)").run();
          this.factsFts = true;
        } catch { /* Optional FTS; lexical scanning remains available. */ }
        try {
          this.db.prepare("CREATE VIRTUAL TABLE IF NOT EXISTS fts_episodes USING fts5(summary)").run();
          this.ftsAvailable = true;
        } catch { /* Optional FTS. */ }
        try {
          this.db.prepare("CREATE VIRTUAL TABLE IF NOT EXISTS fts_knowledge USING fts5(topic, note)").run();
          this.knowledgeFts = true;
        } catch { /* Optional FTS. */ }
        try {
          this.db.prepare("CREATE VIRTUAL TABLE IF NOT EXISTS fts_doc_chunks USING fts5(text)").run();
          this.docChunksFts = true;
        } catch { /* Optional FTS. */ }
        try {
          this.db.prepare("CREATE VIRTUAL TABLE IF NOT EXISTS fts_strategies USING fts5(trigger, body)").run();
          this.strategyFts = true;
        } catch { /* Optional FTS. */ }
        this.reconcileIndexes();
      });
    } catch (error) {
      this.db.close();
      this.closed = true;
      throw error;
    }
  }

  /** Static migration statements: no stored/user strings become SQL syntax. */
  private migrateColumns(): void {
    const migrate = (pragma: string, additions: Array<[string, string]>): void => {
      const columns = new Set((this.db.prepare(pragma).all() as Row[]).map((row) => String(row.name)));
      for (const [name, sql] of additions) if (!columns.has(name)) this.db.prepare(sql).run();
    };
    migrate("PRAGMA table_info(facts)", [
      ["source_chat", "ALTER TABLE facts ADD COLUMN source_chat TEXT"],
      ["embedding", "ALTER TABLE facts ADD COLUMN embedding BLOB"],
      ["embedding_model", "ALTER TABLE facts ADD COLUMN embedding_model TEXT"],
      ["embedding_dimensions", "ALTER TABLE facts ADD COLUMN embedding_dimensions INTEGER"],
      ["embedding_text_hash", "ALTER TABLE facts ADD COLUMN embedding_text_hash TEXT"],
    ]);
    migrate("PRAGMA table_info(episodes)", [
      ["vec_rowid", "ALTER TABLE episodes ADD COLUMN vec_rowid INTEGER"],
      ["recall_count", "ALTER TABLE episodes ADD COLUMN recall_count INTEGER NOT NULL DEFAULT 0"],
      ["embedding_model", "ALTER TABLE episodes ADD COLUMN embedding_model TEXT"],
      ["embedding_dimensions", "ALTER TABLE episodes ADD COLUMN embedding_dimensions INTEGER"],
      ["embedding_text_hash", "ALTER TABLE episodes ADD COLUMN embedding_text_hash TEXT"],
    ]);
    migrate("PRAGMA table_info(knowledge)", [
      ["embedding", "ALTER TABLE knowledge ADD COLUMN embedding BLOB"],
      ["embedding_model", "ALTER TABLE knowledge ADD COLUMN embedding_model TEXT"],
      ["embedding_dimensions", "ALTER TABLE knowledge ADD COLUMN embedding_dimensions INTEGER"],
      ["embedding_text_hash", "ALTER TABLE knowledge ADD COLUMN embedding_text_hash TEXT"],
    ]);
    migrate("PRAGMA table_info(doc_chunks)", [
      ["embedding_model", "ALTER TABLE doc_chunks ADD COLUMN embedding_model TEXT"],
      ["embedding_dimensions", "ALTER TABLE doc_chunks ADD COLUMN embedding_dimensions INTEGER"],
      ["embedding_text_hash", "ALTER TABLE doc_chunks ADD COLUMN embedding_text_hash TEXT"],
    ]);
    migrate("PRAGMA table_info(documents)", [["metadata", "ALTER TABLE documents ADD COLUMN metadata TEXT"]]);
  }

  /** Synchronous, nested-safe atomic writes. Async work must finish before entry. */
  transaction<T>(work: () => T): T {
    if (this.closed) throw new Error("memory store is closed");
    const outer = this.transactionDepth === 0;
    // Names are generated locally, never from caller input; SQLite cannot bind identifiers.
    const savepoint = `memory_${++this.savepointSequence}`;
    this.db.exec(outer ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.transactionDepth++;
    try {
      const result = work();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new Error("MemoryStore.transaction requires a synchronous callback");
      }
      this.db.exec(outer ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      if (outer) this.db.exec("ROLLBACK");
      else {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.transactionDepth) throw new Error("cannot close memory store during a transaction");
    this.db.close();
    this.closed = true;
  }

  /** Reconcile missing, stale and orphan entries, including vector-free legacy text. */
  reconcileIndexes(): void {
    this.transaction(() => {
      if (this.factsFts) {
        this.db.prepare(`DELETE FROM fts_facts WHERE rowid NOT IN (SELECT id FROM facts WHERE superseded_by IS NULL)
          OR rowid IN (SELECT f.id FROM facts f JOIN fts_facts x ON x.rowid = f.id WHERE x.fact != f.fact OR x.category != f.category)`).run();
        this.db.prepare(`INSERT INTO fts_facts(rowid, category, fact)
          SELECT id, category, fact FROM facts WHERE superseded_by IS NULL AND id NOT IN (SELECT rowid FROM fts_facts)`).run();
      }
      if (this.ftsAvailable) {
        this.db.prepare(`DELETE FROM fts_episodes WHERE rowid NOT IN (SELECT id FROM episodes WHERE kind != 'archived')
          OR rowid IN (SELECT e.id FROM episodes e JOIN fts_episodes x ON x.rowid = e.id WHERE x.summary != e.summary)`).run();
        this.db.prepare(`INSERT INTO fts_episodes(rowid, summary)
          SELECT id, summary FROM episodes WHERE kind != 'archived' AND id NOT IN (SELECT rowid FROM fts_episodes)`).run();
      }
      if (this.knowledgeFts) {
        this.db.prepare(`DELETE FROM fts_knowledge WHERE rowid NOT IN (SELECT id FROM knowledge)
          OR rowid IN (SELECT k.id FROM knowledge k JOIN fts_knowledge x ON x.rowid = k.id WHERE x.topic != k.topic OR x.note != k.note)`).run();
        this.db.prepare(`INSERT INTO fts_knowledge(rowid, topic, note)
          SELECT id, topic, note FROM knowledge WHERE id NOT IN (SELECT rowid FROM fts_knowledge)`).run();
      }
      if (this.docChunksFts) {
        this.db.prepare(`DELETE FROM fts_doc_chunks WHERE rowid NOT IN (SELECT c.id FROM doc_chunks c JOIN documents d ON d.id = c.doc_id)
          OR rowid IN (SELECT c.id FROM doc_chunks c JOIN fts_doc_chunks x ON x.rowid = c.id WHERE x.text != c.text)`).run();
        this.db.prepare(`INSERT INTO fts_doc_chunks(rowid, text)
          SELECT c.id, c.text FROM doc_chunks c JOIN documents d ON d.id = c.doc_id
          WHERE c.id NOT IN (SELECT rowid FROM fts_doc_chunks)`).run();
      }
      if (this.vecAvailable) {
        const episodes = this.db.prepare("SELECT * FROM episodes").all() as Row[];
        const vectors = this.db.prepare("SELECT rowid, embedding FROM vec_episodes").all() as Row[];
        const existing = new Map(vectors.map((row) => [Number(row.rowid), row.embedding as Uint8Array]));
        const kept = new Set<number>();
        const indexedEpisodes = new Set<number>();
        for (const row of episodes) {
          const vector = row.kind === "archived" ? null : this.storedEmbedding(row, String(row.summary), String(row.embedding_model ?? ""), 384);
          const rowid = row.vec_rowid == null ? null : Number(row.vec_rowid);
          const stored = rowid === null ? undefined : existing.get(rowid);
          if (vector && rowid !== null && stored && Buffer.from(stored).equals(vectorBuffer(vector)) && !kept.has(rowid)) {
            kept.add(rowid);
            indexedEpisodes.add(Number(row.id));
          } else {
            this.db.prepare("UPDATE episodes SET vec_rowid = NULL WHERE id = ?").run(Number(row.id));
          }
        }
        for (const rowid of existing.keys()) if (!kept.has(rowid)) this.db.prepare("DELETE FROM vec_episodes WHERE rowid = ?").run(BigInt(rowid));
        for (const row of episodes) {
          if (row.kind === "archived" || indexedEpisodes.has(Number(row.id))) continue;
          const vector = this.storedEmbedding(row, String(row.summary), String(row.embedding_model ?? ""), 384);
          if (vector) this.insertEpisodeVector(Number(row.id), vector);
        }
      }
    });
  }

  private now(): string { return new Date().toISOString(); }

  private rowToFact(r: Row): FactRow {
    return {
      id: Number(r.id), category: String(r.category), fact: String(r.fact),
      confidence: Number(r.confidence), importance: Number(r.importance), source: String(r.source),
      source_chat: r.source_chat == null ? null : String(r.source_chat),
      superseded_by: r.superseded_by == null ? null : Number(r.superseded_by),
      created_at: String(r.created_at), updated_at: String(r.updated_at),
    };
  }

  private checkCategory(category: unknown): string {
    const c = String(category ?? "").trim();
    if (!CATEGORIES.includes(c as Category)) throw new Error(`category must be one of: ${CATEGORIES.join(", ")}`);
    return c;
  }

  private checkFact(fact: unknown): string {
    const f = String(fact ?? "").trim();
    if (!f) throw new Error("fact must be a non-empty string");
    if (f.length > 300) throw new Error("fact must be 300 characters or fewer");
    return f;
  }

  /** Model names must be asserted explicitly or supplied by the shared client. */
  private vectorMetadata(vector: Float32Array, model?: string): { model: string | null; dimensions: number } {
    validateEmbedding(vector);
    const known = embeddingMetadata(vector);
    if (model !== undefined && !model.trim()) throw new Error("embedding model must be non-empty");
    if (known && model !== undefined && model !== known.model) throw new Error("embedding provenance/model mismatch");
    const selected = model ?? known?.model ?? null;
    if (selected === "all-minilm:l6-v2") validateEmbedding(vector, 384);
    return { model: selected, dimensions: vector.length };
  }

  private queryModel(vector: Float32Array | null, model?: string): string {
    const selected = model ?? (vector ? embeddingMetadata(vector)?.model : undefined) ?? config.embedModel;
    if (vector) {
      const known = embeddingMetadata(vector);
      if (known && known.model !== selected) throw new Error("query embedding model mismatch");
      validateEmbedding(vector, selected === "all-minilm:l6-v2" ? 384 : undefined);
    }
    return selected;
  }

  private storedEmbedding(row: Row, text: string, model: string, dimensions?: number): Float32Array | null {
    if (!model || row.embedding_model !== model || row.embedding_text_hash !== textHash(text)) return null;
    const count = Number(row.embedding_dimensions);
    const blob = row.embedding;
    if (!Number.isInteger(count) || count <= 0 || count > 65_536 || (dimensions !== undefined && count !== dimensions)
      || !(blob instanceof Uint8Array) || blob.byteLength !== count * 4) return null;
    const bytes = Buffer.from(blob);
    const vector = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    try { validateEmbedding(vector, count); } catch { return null; }
    return vector;
  }

  private lexicalRanks(query: string, sql: string, limit: number): Map<number, number> {
    const terms = termsFor(query);
    if (!terms.length || !limit) return new Map();
    // MATCH syntax is constructed only from Unicode word tokens and passed as a value.
    const expression = terms.map((term) => `"${term}"`).join(" OR ");
    try {
      const rows = this.db.prepare(sql).all(expression, limit) as Row[];
      return new Map(rows.map((row, rank) => [Number(row.id ?? row.rowid), 60 / (60 + rank)]));
    } catch {
      // The canonical text scan still runs when an optional FTS accelerator fails.
      return new Map();
    }
  }

  get(id: number): FactRow | null {
    const row = this.db.prepare("SELECT * FROM facts WHERE id = ?").get(id) as Row | undefined;
    return row ? this.rowToFact(row) : null;
  }

  listActive(limit = 500): FactRow[] {
    return (this.db.prepare("SELECT * FROM facts WHERE superseded_by IS NULL ORDER BY importance DESC, updated_at DESC LIMIT ?")
      .all(boundedLimit(limit)) as Row[]).map((row) => this.rowToFact(row));
  }

  create(input: FactInput): FactRow {
    const category = this.checkCategory(input.category);
    const fact = this.checkFact(input.fact);
    const importance = input.importance === undefined ? 0.8 : clamp01(input.importance);
    const confidence = input.confidence === undefined ? 0.9 : clamp01(input.confidence);
    const source = String(input.source ?? "owner");
    const sourceChat = input.sourceChat ? String(input.sourceChat).slice(0, 140) : null;
    return this.transaction(() => {
      const now = this.now();
      const result = this.db.prepare(`INSERT INTO facts
        (category, fact, confidence, importance, source, source_chat, superseded_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`).run(category, fact, confidence, importance, source, sourceChat, now, now);
      const id = Number(result.lastInsertRowid);
      if (this.factsFts) this.db.prepare("INSERT INTO fts_facts(rowid, category, fact) VALUES (?, ?, ?)").run(id, category, fact);
      const created = this.get(id);
      if (!created) throw new Error("insert failed");
      return created;
    });
  }

  /** Partial update; semantic/FTS state is invalidated in the same transaction. */
  update(id: number, patch: FactInput): FactRow | null {
    return this.transaction(() => {
      const existing = this.get(id);
      if (!existing) return null;
      const category = patch.category !== undefined ? this.checkCategory(patch.category) : existing.category;
      const fact = patch.fact !== undefined ? this.checkFact(patch.fact) : existing.fact;
      const importance = patch.importance !== undefined ? clamp01(patch.importance) : existing.importance;
      const confidence = patch.confidence !== undefined ? clamp01(patch.confidence) : existing.confidence;
      this.db.prepare(`UPDATE facts SET category = ?, fact = ?, importance = ?, confidence = ?, updated_at = ?,
        embedding = NULL, embedding_model = NULL, embedding_dimensions = NULL, embedding_text_hash = NULL WHERE id = ?`)
        .run(category, fact, importance, confidence, this.now(), id);
      if (this.factsFts) {
        this.db.prepare("DELETE FROM fts_facts WHERE rowid = ?").run(id);
        if (existing.superseded_by === null) this.db.prepare("INSERT INTO fts_facts(rowid, category, fact) VALUES (?, ?, ?)").run(id, category, fact);
      }
      return this.get(id);
    });
  }

  /** Real deletion — the privacy principle: what the owner deletes is gone. */
  remove(id: number): boolean {
    return this.transaction(() => {
      if (this.factsFts) this.db.prepare("DELETE FROM fts_facts WHERE rowid = ?").run(id);
      return Number(this.db.prepare("DELETE FROM facts WHERE id = ?").run(id).changes) > 0;
    });
  }

  /** Corrections win atomically: retain history, never recall superseded content. */
  supersede(id: number, input: { fact?: string; category?: string; importance?: number; confidence?: number },
    meta?: { source?: string; sourceChat?: string }): { old: FactRow; replacement: FactRow } {
    return this.transaction(() => {
      const old = this.get(id);
      if (!old) throw new Error(`fact ${id} not found`);
      if (old.superseded_by !== null) throw new Error(`fact ${id} is already superseded`);
      const replacement = this.create({
        category: input.category ?? old.category, fact: input.fact ?? old.fact,
        importance: input.importance ?? old.importance, confidence: input.confidence ?? old.confidence,
        source: meta?.source ?? "owner", sourceChat: meta?.sourceChat,
      });
      this.supersedeBy(id, replacement.id);
      return { old, replacement };
    });
  }

  factCandidates(queryText: string, queryEmbedding: Float32Array | null = null, k = 12, model?: string): FactCandidate[] {
    const limit = boundedLimit(k);
    const selected = this.queryModel(queryEmbedding, model);
    const terms = termsFor(queryText);
    const ranks = this.factsFts ? this.lexicalRanks(queryText,
      "SELECT f.id FROM fts_facts JOIN facts f ON f.id = fts_facts.rowid WHERE fts_facts MATCH ? AND f.superseded_by IS NULL ORDER BY rank LIMIT ?", 500) : new Map<number, number>();
    const literalMatch = queryLiteralMatch(queryText);
    const candidates = (this.db.prepare("SELECT * FROM facts WHERE superseded_by IS NULL").all() as Row[])
      .filter((row) => literalMatch(String(row.fact)).allowed)
      .map((row) => {
        const vector = queryEmbedding ? this.storedEmbedding(row, String(row.fact), selected, queryEmbedding.length) : null;
        const sim = queryEmbedding && vector ? cosine(queryEmbedding, vector) : 0;
        const literal = literalMatch(String(row.fact));
        const kw = matchText(terms, `${row.category} ${row.fact}`) * (ranks.get(Number(row.id)) ?? 1);
        return { ...this.rowToFact(row), ...rankedScore(sim, literal.exact ? Math.max(kw, 1) : kw, literal.exact) };
      })
      .filter((row) => row.kw > 0 || row.sim >= 0.25)
      .sort((a, b) => exactFirst(a, b) || b.score - a.score || b.importance - a.importance || b.updated_at.localeCompare(a.updated_at) || a.id - b.id);
    return uniqueText(candidates, (row) => `${row.category}\n${row.fact.toLowerCase().replace(/\s+/g, " ").trim()}`).slice(0, limit);
  }

  /** Legacy importance recall remains supported; a query opts into relevant selection. */
  recallBlock(limit = 12, query?: string, queryEmbedding: Float32Array | null = null, model?: string): string | null {
    const facts: FactRow[] = query?.trim()
      ? (() => {
          const stable = (this.db.prepare(`SELECT * FROM facts WHERE superseded_by IS NULL AND category IN ('profile', 'like')
            ORDER BY importance DESC, updated_at DESC LIMIT ?`).all(Math.min(3, boundedLimit(limit))) as Row[])
            .map((row) => this.rowToFact(row));
          const relevant = this.factCandidates(query, queryEmbedding, limit, model);
          return [...new Map([...stable, ...relevant].map((fact) => [fact.id, fact])).values()].slice(0, boundedLimit(limit));
        })()
      : this.listActive(limit);
    if (!facts.length) return null;
    const lines = facts.map((fact) => {
      const marker = fact.confidence < 0.75 && fact.source === "extracted"
        ? " (?uncertain — confirm with the owner before relying on it)" : "";
      return `- ${fact.category}: ${fact.fact}${marker}`;
    });
    return ["## Long-term memory — what you know about your owner",
      "Use these owner facts only when relevant; uncertain entries require confirmation.",
      "Never claim to know things not in this list or the current conversation.", "", ...lines].join("\n");
  }

  // ── Embedding maintenance (runs outside the reply path) ─────────────────

  setFactEmbedding(id: number, embedding: Float32Array, model: string, expectedText?: string): boolean {
    const metadata = this.vectorMetadata(embedding, model);
    return this.transaction(() => {
      const row = this.get(id);
      if (!row || row.superseded_by !== null || (expectedText !== undefined && row.fact !== expectedText)) return false;
      return Number(this.db.prepare(`UPDATE facts SET embedding = ?, embedding_model = ?, embedding_dimensions = ?,
        embedding_text_hash = ? WHERE id = ? AND superseded_by IS NULL`)
        .run(vectorBuffer(embedding), metadata.model, metadata.dimensions, textHash(row.fact), id).changes) > 0;
    });
  }

  setKnowledgeEmbedding(id: number, embedding: Float32Array, model: string, expectedText?: string): boolean {
    const metadata = this.vectorMetadata(embedding, model);
    return this.transaction(() => {
      const row = this.db.prepare("SELECT topic, note FROM knowledge WHERE id = ?").get(id) as Row | undefined;
      if (!row) return false;
      const text = `${row.topic}\n${row.note}`;
      if (expectedText !== undefined && text !== expectedText) return false;
      return Number(this.db.prepare(`UPDATE knowledge SET embedding = ?, embedding_model = ?, embedding_dimensions = ?,
        embedding_text_hash = ? WHERE id = ?`)
        .run(vectorBuffer(embedding), metadata.model, metadata.dimensions, textHash(text), id).changes) > 0;
    });
  }

  /** Reembed missing/legacy/stale facts and research. Optimistic guards prevent resurrection after edits/deletes. */
  indexPendingMemories(options: IndexPendingOptions = {}): Promise<IndexPendingResult> {
    if (this.indexing) return this.indexing;
    const run = async (): Promise<IndexPendingResult> => {
      const model = options.model ?? config.embedModel;
      const limit = boundedLimit(options.limit ?? 100, 10_000);
      const embed = options.embed ?? ((text: string, selected: string) => embedText(text, { model: selected }));
      const facts = this.db.prepare("SELECT * FROM facts WHERE superseded_by IS NULL ORDER BY id").all() as Row[];
      const knowledge = this.db.prepare("SELECT * FROM knowledge ORDER BY id").all() as Row[];
      const strategies = this.db.prepare("SELECT * FROM strategies ORDER BY id").all() as Row[];
      const pending = [
        ...facts.map((row) => ({ kind: "fact" as const, row, text: String(row.fact), write: (id: number, vector: Float32Array, model: string, text: string) => this.setFactEmbedding(id, vector, model, text) })),
        ...knowledge.map((row) => ({ kind: "knowledge" as const, row, text: `${row.topic}\n${row.note}`, write: (id: number, vector: Float32Array, model: string, text: string) => this.setKnowledgeEmbedding(id, vector, model, text) })),
        ...strategies.map((row) => ({ kind: "strategy" as const, row, text: `${row.trigger}\n${row.body}`, write: (id: number, vector: Float32Array, model: string, text: string) => this.setStrategyEmbedding(id, vector, model, text) })),
      ].filter((item) => !this.storedEmbedding(item.row, item.text, model, model === "all-minilm:l6-v2" ? 384 : undefined)).slice(0, limit);
      const result: IndexPendingResult = { indexed: 0, skipped: 0, failed: 0 };
      for (const item of pending) {
        if (this.closed) break;
        try {
          const vector = await embed(item.text, model);
          if (this.closed) { result.skipped++; break; }
          const written = item.write(Number(item.row.id), vector, model, item.text);
          if (written) result.indexed++; else result.skipped++;
        } catch { result.failed++; }
      }
      return result;
    };
    this.indexing = run().finally(() => { this.indexing = null; });
    return this.indexing;
  }

  /** Counts only; suitable for health/repair warnings without exposing stored content. */
  embeddingIndexStatus(model = config.embedModel): EmbeddingIndexStatus[] {
    const groups: Array<{ kind: EmbeddingRepairCandidate["kind"]; rows: Row[]; text: (row: Row) => string }> = [
      { kind: "fact", rows: this.db.prepare("SELECT * FROM facts WHERE superseded_by IS NULL").all() as Row[], text: (row) => String(row.fact) },
      { kind: "knowledge", rows: this.db.prepare("SELECT * FROM knowledge").all() as Row[], text: (row) => `${row.topic}\n${row.note}` },
      { kind: "episode", rows: this.db.prepare("SELECT * FROM episodes WHERE kind != 'archived'").all() as Row[], text: (row) => String(row.summary) },
      { kind: "doc_chunk", rows: this.db.prepare("SELECT c.* FROM doc_chunks c JOIN documents d ON d.id = c.doc_id").all() as Row[], text: (row) => String(row.text) },
    ];
    return groups.map((group) => {
      const status: EmbeddingIndexStatus = { kind: group.kind, total: group.rows.length, valid: 0, pending: 0, unknownModel: 0, incompatibleModel: 0, invalid: 0 };
      for (const row of group.rows) {
        if (row.embedding == null) status.pending++;
        else if (!row.embedding_model) status.unknownModel++;
        else if (row.embedding_model !== model) status.incompatibleModel++;
        else if (!this.storedEmbedding(row, group.text(row), model, model === "all-minilm:l6-v2" ? 384 : undefined)) status.invalid++;
        else status.valid++;
      }
      return status;
    });
  }

  /** Explicit maintenance only; callers must opt in before reembedding legacy document/diary data. */
  getEmbeddingRepairCandidates(options: { model?: string; limit?: number; kinds?: EmbeddingRepairCandidate["kind"][] } = {}): EmbeddingRepairCandidate[] {
    const model = options.model ?? config.embedModel;
    const limit = boundedLimit(options.limit ?? 100, 10_000);
    const kinds = options.kinds ?? ["fact", "knowledge", "episode", "doc_chunk"];
    const items: Array<{ kind: EmbeddingRepairCandidate["kind"]; row: Row; text: string }> = [];
    if (kinds.includes("fact")) for (const row of this.db.prepare("SELECT * FROM facts WHERE superseded_by IS NULL ORDER BY id").all() as Row[]) {
      items.push({ kind: "fact", row, text: String(row.fact) });
    }
    if (kinds.includes("knowledge")) for (const row of this.db.prepare("SELECT * FROM knowledge ORDER BY id").all() as Row[]) {
      items.push({ kind: "knowledge", row, text: `${row.topic}\n${row.note}` });
    }
    if (kinds.includes("episode")) for (const row of this.db.prepare("SELECT * FROM episodes WHERE kind != 'archived' ORDER BY id").all() as Row[]) {
      items.push({ kind: "episode", row, text: String(row.summary) });
    }
    if (kinds.includes("doc_chunk")) for (const row of this.db.prepare("SELECT c.* FROM doc_chunks c JOIN documents d ON d.id = c.doc_id ORDER BY c.id").all() as Row[]) {
      items.push({ kind: "doc_chunk", row, text: String(row.text) });
    }
    return items.filter((item) => !this.storedEmbedding(item.row, item.text, model, model === "all-minilm:l6-v2" ? 384 : undefined))
      .slice(0, limit).map((item) => ({ kind: item.kind, id: Number(item.row.id), text: item.text,
        embeddingModel: item.row.embedding_model == null ? null : String(item.row.embedding_model),
        embeddingDimensions: item.row.embedding_dimensions == null ? null : Number(item.row.embedding_dimensions) }));
  }

  // ── Durable conversation review queue ──────────────────────────────────

  enqueueReview(sessionKey: string, exchange: { user: string; assistant: string }): number {
    if (!sessionKey || typeof exchange.user !== "string" || typeof exchange.assistant !== "string") throw new Error("invalid review exchange");
    const result = this.db.prepare("INSERT INTO memory_reviews(session_key, user, assistant, created_at) VALUES (?, ?, ?, ?)")
      .run(sessionKey, exchange.user, exchange.assistant, this.now());
    return Number(result.lastInsertRowid);
  }

  pendingReviews(sessionKey?: string): ReviewRow[] {
    const rows = sessionKey === undefined
      ? this.db.prepare("SELECT id, session_key, user, assistant, facts_done, episode_done FROM memory_reviews ORDER BY id").all()
      : this.db.prepare("SELECT id, session_key, user, assistant, facts_done, episode_done FROM memory_reviews WHERE session_key = ? ORDER BY id").all(sessionKey);
    return rows as unknown as ReviewRow[];
  }

  cancelReviews(sessionKey: string): void {
    this.db.prepare("DELETE FROM memory_reviews WHERE session_key = ?").run(sessionKey);
  }

  /** All IDs must still exist. Called inside the worker's transaction before committing a stage. */
  reviewExists(ids: number[]): boolean {
    if (!ids.length) return false;
    const stmt = this.db.prepare("SELECT 1 FROM memory_reviews WHERE id = ?");
    return ids.every((id) => Number.isSafeInteger(id) && Boolean(stmt.get(id)));
  }

  markReviewStage(ids: number[], stage: "facts" | "episode"): void {
    this.transaction(() => {
      const stmt = stage === "facts"
        ? this.db.prepare("UPDATE memory_reviews SET facts_done = 1 WHERE id = ?")
        : stage === "episode"
          ? this.db.prepare("UPDATE memory_reviews SET episode_done = 1 WHERE id = ?")
          : null;
      if (!stmt) throw new Error("invalid review stage");
      for (const id of ids) stmt.run(id);
    });
  }

  finishReviews(ids: number[]): void {
    this.transaction(() => {
      const stmt = this.db.prepare("DELETE FROM memory_reviews WHERE id = ? AND facts_done = 1 AND episode_done = 1");
      for (const id of ids) stmt.run(id);
    });
  }

  // ── Episodic diary ──────────────────────────────────────────────────────

  private insertEpisodeVector(id: number, embedding: Float32Array): void {
    if (!this.vecAvailable || embedding.length !== 384) return;
    // vec0 errors are isolated in a savepoint; source storage remains valid for cosine fallback.
    try {
      this.transaction(() => {
        const result = this.db.prepare("INSERT INTO vec_episodes(embedding) VALUES (?)").run(vectorBuffer(embedding));
        this.db.prepare("UPDATE episodes SET vec_rowid = ? WHERE id = ?").run(result.lastInsertRowid, id);
      });
    } catch { /* Optional vector accelerator; repair can retry. */ }
  }

  addEpisode(input: { summary: string; embedding: Float32Array | null; sourceChat?: string; kind?: string; embeddingModel?: string }): number {
    if (!input.summary.trim()) throw new Error("episode summary must be non-empty");
    const metadata = input.embedding ? this.vectorMetadata(input.embedding, input.embeddingModel) : null;
    return this.transaction(() => {
      const result = this.db.prepare(`INSERT INTO episodes
        (summary, embedding, kind, source_chat, created_at, embedding_model, embedding_dimensions, embedding_text_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.summary, input.embedding ? vectorBuffer(input.embedding) : null, input.kind ?? "chat", input.sourceChat ?? null,
          this.now(), metadata?.model ?? null, metadata?.dimensions ?? null, metadata?.model ? textHash(input.summary) : null);
      const id = Number(result.lastInsertRowid);
      if (input.kind !== "archived") {
        if (input.embedding && metadata?.model) this.insertEpisodeVector(id, input.embedding);
        if (this.ftsAvailable) this.db.prepare("INSERT INTO fts_episodes(rowid, summary) VALUES (?, ?)").run(id, input.summary);
      }
      return id;
    });
  }

  setEpisodeEmbedding(id: number, embedding: Float32Array, model: string, expectedText?: string): boolean {
    const metadata = this.vectorMetadata(embedding, model);
    return this.transaction(() => {
      const row = this.db.prepare("SELECT summary, kind, vec_rowid FROM episodes WHERE id = ?").get(id) as Row | undefined;
      if (!row || (expectedText !== undefined && row.summary !== expectedText)) return false;
      if (this.vecAvailable && row.vec_rowid != null) this.db.prepare("DELETE FROM vec_episodes WHERE rowid = ?").run(BigInt(Number(row.vec_rowid)));
      this.db.prepare(`UPDATE episodes SET embedding = ?, embedding_model = ?, embedding_dimensions = ?,
        embedding_text_hash = ?, vec_rowid = NULL WHERE id = ?`)
        .run(vectorBuffer(embedding), metadata.model, metadata.dimensions, textHash(String(row.summary)), id);
      if (row.kind !== "archived") this.insertEpisodeVector(id, embedding);
      return true;
    });
  }

  episodesForRecall(model = config.embedModel): Array<{ id: number; summary: string; embedding: Float32Array; created_at: string }> {
    return (this.db.prepare("SELECT * FROM episodes WHERE kind != 'archived' ORDER BY created_at DESC").all() as Row[])
      .flatMap((row) => {
        const vector = this.storedEmbedding(row, String(row.summary), model, model === "all-minilm:l6-v2" ? 384 : undefined);
        return vector ? [{ id: Number(row.id), summary: String(row.summary), embedding: vector, created_at: String(row.created_at) }] : [];
      });
  }

  listRecentEpisodes(limit = 20): Row[] {
    return this.db.prepare("SELECT id, summary, kind, recall_count, source_chat, created_at FROM episodes ORDER BY created_at DESC LIMIT ?")
      .all(boundedLimit(limit)) as Row[];
  }

  markEpisodesRecalled(ids: number[]): void {
    this.transaction(() => {
      const stmt = this.db.prepare("UPDATE episodes SET recall_count = recall_count + 1 WHERE id = ? AND kind != 'archived'");
      for (const id of ids) stmt.run(id);
    });
  }

  archiveStaleEpisodes(days: number): number {
    if (!Number.isFinite(days) || days < 0) throw new Error("archive days must be non-negative");
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT id, vec_rowid FROM episodes WHERE kind = 'chat' AND recall_count = 0 AND created_at < ?").all(cutoff) as Row[];
      for (const row of rows) {
        if (this.ftsAvailable) this.db.prepare("DELETE FROM fts_episodes WHERE rowid = ?").run(Number(row.id));
        if (this.vecAvailable && row.vec_rowid != null) this.db.prepare("DELETE FROM vec_episodes WHERE rowid = ?").run(BigInt(Number(row.vec_rowid)));
      }
      const result = this.db.prepare("UPDATE episodes SET kind = 'archived', vec_rowid = NULL WHERE kind = 'chat' AND recall_count = 0 AND created_at < ?").run(cutoff);
      return Number(result.changes);
    });
  }

  supersedeBy(loserId: number, winnerId: number): boolean {
    if (loserId === winnerId) return false;
    return this.transaction(() => {
      const winner = this.get(winnerId);
      if (!winner || winner.superseded_by !== null) return false;
      const result = this.db.prepare(`UPDATE facts SET superseded_by = ?, embedding = NULL, embedding_model = NULL,
        embedding_dimensions = NULL, embedding_text_hash = NULL WHERE id = ? AND superseded_by IS NULL`).run(winnerId, loserId);
      if (this.factsFts && Number(result.changes)) this.db.prepare("DELETE FROM fts_facts WHERE rowid = ?").run(loserId);
      return Number(result.changes) > 0;
    });
  }

  checkpoint(): void {
    if (this.transactionDepth) throw new Error("cannot checkpoint during a memory transaction");
    const result = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number };
    if (Number(result.busy) !== 0 || Number(result.log) > Number(result.checkpointed)) {
      throw new Error("memory checkpoint incomplete; refusing an inconsistent database-only backup");
    }
  }

  deleteEpisode(id: number): boolean {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT vec_rowid FROM episodes WHERE id = ?").get(id) as Row | undefined;
      if (this.ftsAvailable) this.db.prepare("DELETE FROM fts_episodes WHERE rowid = ?").run(id);
      if (this.vecAvailable && row?.vec_rowid != null) this.db.prepare("DELETE FROM vec_episodes WHERE rowid = ?").run(BigInt(Number(row.vec_rowid)));
      return Number(this.db.prepare("DELETE FROM episodes WHERE id = ?").run(id).changes) > 0;
    });
  }

  /** Semantic/lexical union. Always scan valid source vectors so partial/missing vec0 indexes cannot hide memories. */
  episodeCandidates(queryText: string, queryEmbedding: Float32Array | null, perSourceLimit = 12, model?: string): EpisodeCandidate[] {
    const limit = boundedLimit(perSourceLimit);
    const selected = this.queryModel(queryEmbedding, model);
    const terms = termsFor(queryText);
    const ranks = this.ftsAvailable ? this.lexicalRanks(queryText,
      "SELECT e.id FROM fts_episodes JOIN episodes e ON e.id = fts_episodes.rowid WHERE fts_episodes MATCH ? AND e.kind != 'archived' ORDER BY rank LIMIT ?", 500) : new Map<number, number>();
    const semanticRanks = new Map<number, number>();
    if (this.vecAvailable && queryEmbedding?.length === 384 && limit) {
      try {
        const vectors = this.db.prepare("SELECT rowid, distance FROM vec_episodes WHERE embedding MATCH ? ORDER BY distance LIMIT ?")
          .all(vectorBuffer(queryEmbedding), limit) as Row[];
        const lookup = this.db.prepare("SELECT id FROM episodes WHERE vec_rowid = ? AND kind != 'archived'");
        vectors.forEach((vector, index) => {
          // vec0 rowids are not episode IDs, especially after deletion/migration.
          const episode = lookup.get(BigInt(Number(vector.rowid))) as Row | undefined;
          if (episode) semanticRanks.set(Number(episode.id), 60 / (60 + index));
        });
      } catch { /* Valid source vectors below provide the fallback, even on an empty accelerator result. */ }
    }
    const literalMatch = queryLiteralMatch(queryText);
    const rows = (this.db.prepare("SELECT * FROM episodes WHERE kind != 'archived'").all() as Row[])
      .filter((row) => literalMatch(String(row.summary)).allowed).map((row) => {
      const vector = queryEmbedding ? this.storedEmbedding(row, String(row.summary), selected, queryEmbedding.length) : null;
      const sim = queryEmbedding && vector ? cosine(queryEmbedding, vector) : 0;
      const literal = literalMatch(String(row.summary));
      const kw = matchText(terms, String(row.summary)) * (ranks.get(Number(row.id)) ?? 1);
      return { id: Number(row.id), summary: String(row.summary), created_at: String(row.created_at), embedding: vector,
        ...rankedScore(sim, literal.exact ? Math.max(kw, 1) : kw, literal.exact) };
    });
    const relevant = rows.filter((row) => row.kw > 0 || row.sim > 0);
    const semantic = relevant.filter((row) => row.embedding && row.sim > 0)
      .sort((a, b) => exactFirst(a, b) || b.sim - a.sim || (semanticRanks.get(b.id) ?? 0) - (semanticRanks.get(a.id) ?? 0)).slice(0, limit);
    const lexical = relevant.filter((row) => row.kw > 0).sort((a, b) => exactFirst(a, b) || b.kw - a.kw).slice(0, limit);
    return uniqueText([...new Map([...semantic, ...lexical].map((row) => [row.id, row])).values()]
      .sort((a, b) => exactFirst(a, b) || b.score - a.score || b.created_at.localeCompare(a.created_at) || a.id - b.id),
      (row) => row.summary.toLowerCase().replace(/\s+/g, " ").trim());
  }

  allEpisodesWithEmbeddings(model = config.embedModel): EpisodeCandidate[] {
    return this.episodesForRecall(model).map((row) => ({ ...row, sim: 0, kw: 0, score: 0 }));
  }

  // ── Knowledge notes ────────────────────────────────────────────────────

  addKnowledge(input: { topic: string; note: string; sources?: string }): number {
    return this.transaction(() => {
      const result = this.db.prepare("INSERT INTO knowledge(topic, note, sources, learned_at) VALUES (?, ?, ?, ?)")
        .run(input.topic, input.note, input.sources ?? null, this.now());
      const id = Number(result.lastInsertRowid);
      if (this.knowledgeFts) this.db.prepare("INSERT INTO fts_knowledge(rowid, topic, note) VALUES (?, ?, ?)").run(id, input.topic, input.note);
      return id;
    });
  }

  knowledgeCandidates(queryText: string, limit = 2, queryEmbedding: Float32Array | null = null, model?: string): KnowledgeCandidate[] {
    const selected = this.queryModel(queryEmbedding, model);
    const terms = termsFor(queryText);
    const ranks = this.knowledgeFts ? this.lexicalRanks(queryText,
      "SELECT k.id FROM fts_knowledge JOIN knowledge k ON k.id = fts_knowledge.rowid WHERE fts_knowledge MATCH ? ORDER BY rank LIMIT ?", 500) : new Map<number, number>();
    const literalMatch = queryLiteralMatch(queryText);
    const candidates = (this.db.prepare("SELECT * FROM knowledge").all() as Row[])
      .filter((row) => literalMatch(`${row.topic}\n${row.note}`).allowed).map((row) => {
      const text = `${row.topic}\n${row.note}`;
      const vector = queryEmbedding ? this.storedEmbedding(row, text, selected, queryEmbedding.length) : null;
      const sim = queryEmbedding && vector ? cosine(queryEmbedding, vector) : 0;
      const literal = literalMatch(text);
      const kw = matchText(terms, text) * (ranks.get(Number(row.id)) ?? 1);
      return { id: Number(row.id), topic: String(row.topic), note: String(row.note), sources: row.sources == null ? null : String(row.sources), learned_at: String(row.learned_at), ...rankedScore(sim, literal.exact ? Math.max(kw, 1) : kw, literal.exact) };
    }).filter((row) => row.kw > 0 || row.sim >= 0.25)
      .sort((a, b) => exactFirst(a, b) || b.score - a.score || b.learned_at.localeCompare(a.learned_at) || a.id - b.id);
    return uniqueText(candidates, (row) => `${row.topic}\n${row.note}\n${row.sources ?? ""}`.toLowerCase().replace(/\s+/g, " ").trim())
      .slice(0, boundedLimit(limit));
  }

  listRecentKnowledge(limit = 20): Row[] {
    return this.db.prepare("SELECT id, topic, note, sources, learned_at FROM knowledge ORDER BY learned_at DESC LIMIT ?")
      .all(boundedLimit(limit)) as Row[];
  }

  deleteKnowledge(id: number): boolean {
    return this.transaction(() => {
      if (this.knowledgeFts) this.db.prepare("DELETE FROM fts_knowledge WHERE rowid = ?").run(id);
      return Number(this.db.prepare("DELETE FROM knowledge WHERE id = ?").run(id).changes) > 0;
    });
  }

  // ── Task strategy library ──────────────────────────────────────────────

  setStrategyEmbedding(id: number, embedding: Float32Array, model: string, expectedText?: string): boolean {
    const metadata = this.vectorMetadata(embedding, model);
    return this.transaction(() => {
      const row = this.db.prepare("SELECT trigger, body FROM strategies WHERE id = ?").get(id) as Row | undefined;
      if (!row) return false;
      const text = `${row.trigger}\n${row.body}`;
      if (expectedText !== undefined && text !== expectedText) return false;
      return Number(this.db.prepare(`UPDATE strategies SET embedding = ?, embedding_model = ?, embedding_dimensions = ?,
        embedding_text_hash = ? WHERE id = ?`)
        .run(vectorBuffer(embedding), metadata.model, metadata.dimensions, textHash(text), id).changes) > 0;
    });
  }

  addStrategy(input: { trigger: string; body: string; category?: string; source?: string }): number {
    const trigger = String(input.trigger ?? "").trim().slice(0, 300);
    const body = String(input.body ?? "").trim().slice(0, 4000);
    if (!trigger || !body) throw new Error("strategy needs a trigger and body");
    if (!["seed", "learned", "owner"].includes(String(input.source ?? "seed"))) throw new Error("invalid strategy source");
    return this.transaction(() => {
      const result = this.db.prepare(`INSERT INTO strategies(trigger, body, category, source, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(trigger, body, input.category ? String(input.category).slice(0, 60) : null,
        String(input.source ?? "seed"), this.now());
      const id = Number(result.lastInsertRowid);
      if (this.strategyFts) this.db.prepare("INSERT INTO fts_strategies(rowid, trigger, body) VALUES (?, ?, ?)").run(id, trigger, body);
      return id;
    });
  }

  strategyCandidates(queryText: string, limit = 2, queryEmbedding: Float32Array | null = null, model?: string): Array<{
    id: number; trigger: string; body: string; category: string | null; source: string; sim: number; kw: number; score: number;
  }> {
    const selected = this.queryModel(queryEmbedding, model);
    const ranks = this.strategyFts ? this.lexicalRanks(queryText,
      "SELECT s.id FROM fts_strategies JOIN strategies s ON s.id = fts_strategies.rowid WHERE fts_strategies MATCH ? ORDER BY rank LIMIT ?", 200)
      : new Map<number, number>();
    const candidates = (this.db.prepare("SELECT * FROM strategies").all() as Row[]).map((row) => {
      const text = `${row.trigger}\n${row.body}`;
      const vector = queryEmbedding ? this.storedEmbedding(row, text, selected, queryEmbedding.length) : null;
      const sim = queryEmbedding && vector ? cosine(queryEmbedding, vector) : 0;
      // Proven templates outrank untested ones; failures decay without deletion.
      const reliability = (Number(row.success_count) + 1) / (Number(row.success_count) + Number(row.fail_count) + 2);
      const kw = (matchText(termsFor(queryText), text) * (ranks.get(Number(row.id)) ?? 1)) * reliability;
      return { id: Number(row.id), trigger: String(row.trigger), body: String(row.body), category: row.category == null ? null : String(row.category),
        source: String(row.source), sim, kw, score: sim * 0.6 + Math.min(kw, 1) * 0.4 };
    }).filter((row) => row.kw > 0 || row.sim >= 0.3)
      .sort((a, b) => b.score - a.score || a.id - b.id)
      .slice(0, boundedLimit(limit));
    return candidates;
  }

  countStrategies(source?: string): number {
    const row = source
      ? this.db.prepare("SELECT COUNT(*) AS n FROM strategies WHERE source = ?").get(source) as Row
      : this.db.prepare("SELECT COUNT(*) AS n FROM strategies").get() as Row;
    return Number(row.n);
  }

  recordStrategyOutcome(ids: number[], success: boolean): void {
    const unique = [...new Set(ids.map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 20);
    if (!unique.length) return;
    const column = success ? "success_count" : "fail_count";
    const placeholders = unique.map(() => "?").join(", ");
    this.transaction(() => {
      this.db.prepare(`UPDATE strategies SET ${column} = ${column} + 1, last_used_at = ? WHERE id IN (${placeholders})`)
        .run(this.now(), ...unique);
    });
  }

  listStrategies(limit = 50): Row[] {
    return this.db.prepare(`SELECT id, trigger, body, category, source, success_count, fail_count, created_at, last_used_at
      FROM strategies ORDER BY success_count DESC, fail_count ASC, id ASC LIMIT ?`).all(boundedLimit(limit)) as Row[];
  }

  deleteStrategy(id: number): boolean {
    return this.transaction(() => {
      if (this.strategyFts) this.db.prepare("DELETE FROM fts_strategies WHERE rowid = ?").run(id);
      return Number(this.db.prepare("DELETE FROM strategies WHERE id = ?").run(id).changes) > 0;
    });
  }

  // ── Reminders ──────────────────────────────────────────────────────────

  addReminder(text: string, dueAt: string): number {
    const result = this.db.prepare("INSERT INTO reminders(text, due_at, status, created_at) VALUES (?, ?, 'pending', ?)")
      .run(text.slice(0, 300), dueAt, this.now());
    return Number(result.lastInsertRowid);
  }

  dueReminders(nowIso: string): Array<{ id: number; text: string; due_at: string }> {
    return this.db.prepare("SELECT id, text, due_at FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at")
      .all(nowIso) as Array<{ id: number; text: string; due_at: string }>;
  }

  markReminderFired(id: number): void { this.db.prepare("UPDATE reminders SET status = 'fired' WHERE id = ?").run(id); }
  listPendingReminders(): Array<{ id: number; text: string; due_at: string }> {
    return this.db.prepare("SELECT id, text, due_at FROM reminders WHERE status = 'pending' ORDER BY due_at LIMIT 20")
      .all() as Array<{ id: number; text: string; due_at: string }>;
  }
  deleteReminder(id: number): boolean { return Number(this.db.prepare("DELETE FROM reminders WHERE id = ?").run(id).changes) > 0; }

  // ── Documents: global hybrid chunk retrieval ───────────────────────────

  private documentMetadata(raw: unknown): DocumentMetadata {
    try {
      const value: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!value || typeof value !== "object") return {};
      const data = value as Record<string, unknown>;
      const metadata: DocumentMetadata = {};
      if (Array.isArray(data.warnings)) metadata.warnings = data.warnings.filter((v): v is string => typeof v === "string");
      if (typeof data.ocr === "boolean") metadata.ocr = data.ocr;
      if (typeof data.totalChunks === "number" && Number.isSafeInteger(data.totalChunks) && data.totalChunks >= 0) metadata.totalChunks = data.totalChunks;
      if (typeof data.conversionStatus === "string") metadata.conversionStatus = data.conversionStatus;
      return metadata;
    } catch { return {}; }
  }

  addDocument(name: string, file: string, chunks: number, metadata?: DocumentMetadata): number {
    const result = this.db.prepare("INSERT INTO documents(name, file, chunks, created_at, metadata) VALUES (?, ?, ?, ?, ?)")
      .run(name.slice(0, 200), file, chunks, this.now(), metadata ? JSON.stringify(this.documentMetadata(metadata)) : null);
    return Number(result.lastInsertRowid);
  }

  getDocument(id: number): ({ id: number; name: string; file: string; chunks: number; created_at: string; metadata: DocumentMetadata } & DocumentMetadata) | null {
    const row = this.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as Row | undefined;
    if (!row) return null;
    const metadata = this.documentMetadata(row.metadata);
    return { id: Number(row.id), name: String(row.name), file: String(row.file), chunks: Number(row.chunks),
      created_at: String(row.created_at), metadata, ...metadata };
  }

  findDocumentByName(query: string): { id: number; name: string } | null {
    const q = query.toLowerCase().trim();
    if (!q) return null;
    const rows = this.db.prepare("SELECT id, name FROM documents ORDER BY created_at DESC").all() as Array<{ id: number; name: string }>;
    const id = /^#(\d+)$/.exec(q);
    if (id) return rows.find((row) => row.id === Number(id[1])) ?? null;
    const exact = rows.filter((row) => row.name.toLowerCase() === q);
    if (exact.length) return exact.length === 1 ? exact[0] : null;
    const matches = rows.filter((row) => row.name.toLowerCase().includes(q));
    return matches.length === 1 ? matches[0] : null;
  }

  listDocuments(limit = 30): Row[] {
    return (this.db.prepare("SELECT id, name, file, chunks, created_at, metadata FROM documents ORDER BY created_at DESC LIMIT ?")
      .all(boundedLimit(limit)) as Row[]).map((row) => ({ ...row, metadata: this.documentMetadata(row.metadata) }));
  }

  addDocChunk(docId: number, index: number, text: string, embedding: Float32Array | null, embeddingModel?: string): void {
    const metadata = embedding ? this.vectorMetadata(embedding, embeddingModel) : null;
    const storedText = text.slice(0, 2000);
    if (embedding && storedText !== text) throw new Error("embedded chunk exceeds 2000 characters; split before embedding");
    this.transaction(() => {
      if (!this.getDocument(docId)) throw new Error(`document ${docId} not found`);
      const result = this.db.prepare(`INSERT INTO doc_chunks
        (doc_id, chunk_index, text, embedding, embedding_model, embedding_dimensions, embedding_text_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(docId, index, storedText, embedding ? vectorBuffer(embedding) : null, metadata?.model ?? null,
          metadata?.dimensions ?? null, metadata?.model ? textHash(storedText) : null);
      if (this.docChunksFts) this.db.prepare("INSERT INTO fts_doc_chunks(rowid, text) VALUES (?, ?)").run(result.lastInsertRowid, storedText);
    });
  }

  setDocChunkEmbedding(id: number, embedding: Float32Array, model: string, expectedText?: string): boolean {
    const metadata = this.vectorMetadata(embedding, model);
    return this.transaction(() => {
      const row = this.db.prepare("SELECT c.text FROM doc_chunks c JOIN documents d ON d.id = c.doc_id WHERE c.id = ?").get(id) as Row | undefined;
      if (!row || (expectedText !== undefined && row.text !== expectedText)) return false;
      return Number(this.db.prepare(`UPDATE doc_chunks SET embedding = ?, embedding_model = ?, embedding_dimensions = ?,
        embedding_text_hash = ? WHERE id = ?`).run(vectorBuffer(embedding), metadata.model, metadata.dimensions, textHash(String(row.text)), id).changes) > 0;
    });
  }

  docChunksFor(docId: number, model = config.embedModel): Array<{ id: number; index: number; text: string; embedding: Float32Array | null; embeddingModel: string | null; embeddingDimensions: number | null }> {
    return (this.db.prepare("SELECT c.* FROM doc_chunks c JOIN documents d ON d.id = c.doc_id WHERE c.doc_id = ? ORDER BY c.chunk_index")
      .all(docId) as Row[]).map((row) => ({ id: Number(row.id), index: Number(row.chunk_index), text: String(row.text),
        embedding: this.storedEmbedding(row, String(row.text), model, model === "all-minilm:l6-v2" ? 384 : undefined),
        embeddingModel: row.embedding_model == null ? null : String(row.embedding_model),
        embeddingDimensions: row.embedding_dimensions == null ? null : Number(row.embedding_dimensions) }));
  }

  /** Global by default; docId explicitly scopes to an active document without a recency prefilter. */
  docCandidates(queryText: string, queryEmbedding: Float32Array | null, docId?: number | null, k = 12, model?: string): DocCandidate[] {
    const selected = this.queryModel(queryEmbedding, model);
    const terms = termsFor(queryText);
    const ranks = this.docChunksFts ? this.lexicalRanks(queryText,
      "SELECT c.id FROM fts_doc_chunks JOIN doc_chunks c ON c.id = fts_doc_chunks.rowid JOIN documents d ON d.id = c.doc_id WHERE fts_doc_chunks MATCH ? ORDER BY rank LIMIT ?", 500) : new Map<number, number>();
    const rows = docId == null
      ? this.db.prepare("SELECT c.*, d.name, d.metadata FROM doc_chunks c JOIN documents d ON d.id = c.doc_id").all()
      : this.db.prepare("SELECT c.*, d.name, d.metadata FROM doc_chunks c JOIN documents d ON d.id = c.doc_id WHERE c.doc_id = ?").all(docId);
    const literalMatch = queryLiteralMatch(queryText);
    const candidates = (rows as Row[]).filter((row) => literalMatch(String(row.text)).allowed).map((row) => {
      const vector = queryEmbedding ? this.storedEmbedding(row, String(row.text), selected, queryEmbedding.length) : null;
      const sim = vector && queryEmbedding ? cosine(queryEmbedding, vector) : 0;
      const literal = literalMatch(String(row.text));
      const kw = matchText(terms, `${row.name} ${row.text}`) * (ranks.get(Number(row.id)) ?? 1);
      return { id: Number(row.id), name: String(row.name), docId: Number(row.doc_id), index: Number(row.chunk_index),
        text: String(row.text), embedding: vector, embeddingModel: row.embedding_model == null ? null : String(row.embedding_model),
        embeddingDimensions: row.embedding_dimensions == null ? null : Number(row.embedding_dimensions),
        metadata: this.documentMetadata(row.metadata), ...rankedScore(sim, literal.exact ? Math.max(kw, 1) : kw, literal.exact) };
    }).filter((row) => docId != null || row.kw > 0 || row.sim > 0)
      .sort((a, b) => exactFirst(a, b) || b.score - a.score || a.docId - b.docId || a.index - b.index || a.id - b.id);
    // Keep distinct document citations; deduplicate only identical chunks from the same source.
    return uniqueText(candidates, (row) => `${row.docId}\n${row.text.toLowerCase().replace(/\s+/g, " ").trim()}`)
      .slice(0, boundedLimit(k));
  }

  docChunkCandidates(queryText: string, queryEmbedding: Float32Array | null, limit = 12,
    options: { model?: string; docId?: number | null } = {}): DocCandidate[] {
    return this.docCandidates(queryText, queryEmbedding, options.docId, limit, options.model);
  }

  deleteDocument(id: number): boolean {
    return this.transaction(() => {
      // FTS must go first while the source chunk IDs still exist.
      if (this.docChunksFts) this.db.prepare("DELETE FROM fts_doc_chunks WHERE rowid IN (SELECT id FROM doc_chunks WHERE doc_id = ?)").run(id);
      this.db.prepare("DELETE FROM doc_chunks WHERE doc_id = ?").run(id);
      return Number(this.db.prepare("DELETE FROM documents WHERE id = ?").run(id).changes) > 0;
    });
  }
}
