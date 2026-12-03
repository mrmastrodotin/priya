import { config } from "./config.js";

export interface EmbeddingMetadata {
  model: string;
  dimensions: number;
}

export interface EmbedOptions {
  model?: string;
  dimensions?: number;
  signal?: AbortSignal;
}

// Only vectors returned by the shared client carry implicit model provenance.
// A bare legacy Float32Array is never assumed to belong to today's model.
const provenance = new WeakMap<Float32Array, EmbeddingMetadata>();

export function embeddingMetadata(vector: Float32Array): EmbeddingMetadata | null {
  const metadata = provenance.get(vector);
  return metadata ? { ...metadata } : null;
}

/** Reject malformed vectors instead of comparing a matching prefix. */
export function validateEmbedding(vector: Float32Array, dimensions?: number): void {
  if (!(vector instanceof Float32Array) || vector.length === 0 || vector.length > 65_536) {
    throw new Error("embedding must be a non-empty Float32Array (at most 65536 dimensions)");
  }
  if (dimensions !== undefined && vector.length !== dimensions) {
    throw new Error(`embedding dimension mismatch: expected ${dimensions}, got ${vector.length}`);
  }
  let norm = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new Error("embedding contains non-finite values");
    norm += value * value;
  }
  if (!(norm > 0) || !Number.isFinite(norm)) throw new Error("embedding has an invalid norm");
}

/** Embed a short text through the shared, local Ollama client. */
export async function embedText(text: string, options: EmbedOptions = {}): Promise<Float32Array> {
  const model = (options.model ?? config.embedModel).trim();
  if (!model) throw new Error("embedding model must be non-empty");
  const timeout = AbortSignal.timeout(30_000);
  const res = await fetch(`${config.ollamaHost}/api/embed`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    body: JSON.stringify({ model, input: text.slice(0, 2000) }),
  });
  if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
  const data = (await res.json()) as { embeddings?: unknown; model?: unknown };
  if (!Array.isArray(data.embeddings) || data.embeddings.length !== 1) {
    throw new Error("embed: expected exactly one embedding");
  }
  const arr: unknown = data.embeddings[0];
  if (!Array.isArray(arr) || arr.length === 0 || arr.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
    throw new Error("embed: invalid response vector");
  }
  if (data.model !== undefined && data.model !== model) throw new Error("embed: response model mismatch");
  const vector = new Float32Array(arr);
  const dimensions = options.dimensions ?? (model === "all-minilm:l6-v2" ? 384 : undefined);
  validateEmbedding(vector, dimensions);
  provenance.set(vector, { model, dimensions: vector.length });
  return vector;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return 0;
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? Math.max(-1, Math.min(1, dot / (Math.sqrt(na) * Math.sqrt(nb)))) : 0;
}
