import { config } from "./config.js";
import { createThinkingStreamFilter } from "./sanitize.js";

function localOllamaTarget(): URL {
  const url = new URL(config.ollamaHost);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) throw new Error("Local inference must use the configured loopback Ollama service, not an external or private host");
  return new URL("/api/chat", url);
}

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string; images?: string[] };

export interface ChatStats {
  /** Model load time reported by Ollama (ms) — paid once per keep_alive window. */
  loadMs: number;
  promptTokens: number;
  evalTokens: number;
  evalTps: number;
  /** Wall time from request to first output token (ms). */
  firstTokenMs: number;
  /** Wall time for the whole reply (ms). */
  totalMs: number;
}

export interface StreamHandlers {
  onFirstToken?: () => void;
  onThinking?: (text: string) => void;
  onDelta: (text: string) => void;
}

export interface StreamOptions {
  /** JSON schema for Ollama structured output (extraction). */
  format?: unknown;
  /** Override the global think flag per call. */
  think?: boolean;
  /** Abort runaway thinking before any content token if it exceeds this character cap. */
  maxThinkingChars?: number;
  model?: string;
  signal?: AbortSignal;
  maxOutputChars?: number;
}

export class ThinkingLimitError extends Error {
  constructor() {
    super("Thinking limit exceeded before content");
    this.name = "ThinkingLimitError";
  }
}

/**
 * Streams one chat completion from Ollama's /api/chat (NDJSON stream).
 * Throws with a friendly message on connection/HTTP problems.
 */
export async function streamChat(
  messages: ChatMessage[],
  handlers: StreamHandlers,
  opts?: StreamOptions,
): Promise<ChatStats> {
  const started = Date.now();
  let firstTokenMs = -1;

  let res: Response;
  try {
    res = await fetch(localOllamaTarget(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: opts?.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
      body: JSON.stringify({
        model: opts?.model ?? config.ollamaModel,
        messages,
        stream: true,
        think: opts?.think ?? config.think,
        format: opts?.format,
        keep_alive: config.keepAlive,
        options: { num_ctx: config.numCtx },
      }),
    });
  } catch (err) {
    throw new Error(
      `Cannot reach Ollama at ${config.ollamaHost} (${(err as Error).message}). ` +
        `Is Ollama running? Start the Ollama app or "ollama serve", or set OLLAMA_HOST in .env.`,
    );
  }

  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Ollama HTTP ${res.status}: ${detail.slice(0, 300) || "no body"}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let done: Record<string, unknown> | null = null;
  let outputChars = 0;
  let thinkingChars = 0;
  let exceededThinkingLimit = false;

  const recordThinking = (thinking: string) => {
    if (!thinking) return;
    thinkingChars += thinking.length;
    handlers.onThinking?.(thinking);
    if (opts?.maxThinkingChars && thinkingChars > opts.maxThinkingChars && outputChars === 0) {
      exceededThinkingLimit = true;
    }
  };

  const emitDelta = (cleanPiece: string) => {
    if (!cleanPiece) return;
    outputChars += cleanPiece.length;
    if (outputChars > (opts?.maxOutputChars ?? 32_000)) return;
    if (firstTokenMs < 0) {
      firstTokenMs = Date.now() - started;
      handlers.onFirstToken?.();
    }
    handlers.onDelta(cleanPiece);
  };

  const thinkFilter = createThinkingStreamFilter({
    onThinking: recordThinking,
    onDelta: emitDelta,
  });

  readLoop: while (true) {
    const { value, done: eof } = await reader.read();
    if (eof) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let obj: Record<string, any>;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.error) throw new Error(`Ollama error: ${obj.error}`);
      const thinking: string = obj.message?.thinking ?? "";
      if (thinking) {
        recordThinking(thinking);
        if (exceededThinkingLimit) {
          await reader.cancel();
          throw new ThinkingLimitError();
        }
      }
      const piece: string = obj.message?.content ?? "";
      if (piece) {
        thinkFilter.push(piece);
        if (exceededThinkingLimit) {
          await reader.cancel();
          throw new ThinkingLimitError();
        }
        if (outputChars > (opts?.maxOutputChars ?? 32_000)) {
          await reader.cancel();
          throw new Error("Model output exceeded the reply limit");
        }
      }
      if (obj.done) {
        done = obj;
        break readLoop;
      }
    }
  }

  thinkFilter.flush();
  if (exceededThinkingLimit) throw new ThinkingLimitError();
  if (outputChars > (opts?.maxOutputChars ?? 32_000)) throw new Error("Model output exceeded the reply limit");

  if (!done) throw new Error("Ollama stream ended without a done message");

  const evalDurationMs = Number(done.eval_duration ?? 0) / 1e6;
  const evalTokens = Number(done.eval_count ?? 0);
  return {
    loadMs: Math.round(Number(done.load_duration ?? 0) / 1e6),
    promptTokens: Number(done.prompt_eval_count ?? 0),
    evalTokens,
    evalTps: evalDurationMs > 0 ? Number(((evalTokens / evalDurationMs) * 1000).toFixed(1)) : 0,
    firstTokenMs,
    totalMs: Date.now() - started,
  };
}
