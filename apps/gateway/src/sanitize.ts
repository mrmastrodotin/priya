/**
 * Pure filtering and sanitization helpers for model streams and final replies.
 * Ensures internal thinking tags (<think>...</think>) and tool-calling syntax
 * ([TOOL: ...], <tool_call>...</tool_call>) never reach user-facing output.
 */

const CHATML_TOKEN_RE = /<\|(?:tool_call|tool_response|im_start|im_end|endoftext|end_of_text)\|>/gi;
const THINK_BLOCK_RE = /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi;
const THINK_TAIL_RE = /<think(?:ing)?>[\s\S]*$/i;
const TOOL_CALL_BLOCK_RE = /<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi;
const TOOL_CALL_TAIL_RE = /<tool_call\b[\s\S]*$/i;

/** Returns true if text contains model tool-call markup. */
export function hasToolMarkup(text: string): boolean {
  return /\[TOOL:\s*[A-Za-z0-9_.-]+|<tool_call\b/i.test(text);
}

/**
 * Finds the end index (exclusive) of a `[TOOL: name {...}]` marker starting at
 * `start`, tracking JSON string escapes and `{}` / `[]` nesting so arrays like
 * `"coordinate":[100,200]` do not close the marker prematurely.
 */
function findToolMarkerEnd(text: string, start: number): number {
  const header = text.slice(start).match(/^\[TOOL:\s*[A-Za-z0-9_.-]+(?:\s+|$)/i);
  if (!header) return -1;
  let i = start + header[0].length;
  let braceDepth = 0;
  let inString = false;
  let escaped = false;
  let sawBrace = false;

  for (; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      sawBrace = true;
      braceDepth++;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      continue;
    }
    if (ch === "]" && (!sawBrace || braceDepth === 0)) {
      return i + 1;
    }
    if (!sawBrace && (ch === "\n" || ch === "\r")) {
      return i;
    }
  }
  return text.length;
}

/** Strips all `[TOOL: ...]`, `<tool_call>`, `<think>`, and stray model tokens. */
export function stripInternalMarkup(text: string): string {
  if (!text) return "";
  let out = text
    .replace(THINK_BLOCK_RE, "")
    .replace(THINK_TAIL_RE, "")
    .replace(TOOL_CALL_BLOCK_RE, "")
    .replace(TOOL_CALL_TAIL_RE, "")
    .replace(CHATML_TOKEN_RE, "");

  let result = "";
  let cursor = 0;
  while (cursor < out.length) {
    const idx = out.toUpperCase().indexOf("[TOOL:", cursor);
    if (idx < 0) {
      result += out.slice(cursor);
      break;
    }
    const end = findToolMarkerEnd(out, idx);
    if (end < 0) {
      result += out.slice(cursor, idx + 6);
      cursor = idx + 6;
      continue;
    }
    result += out.slice(cursor, idx);
    cursor = end;
    while (cursor < out.length && (out[cursor] === " " || out[cursor] === "\t")) cursor++;
    if (out[cursor] === "\r") cursor++;
    if (out[cursor] === "\n") cursor++;
  }

  return result.replace(/\n{3,}/g, "\n\n").trim();
}

function longestSuffixPrefix(buffer: string, targets: readonly string[]): number {
  const lower = buffer.toLowerCase();
  let best = 0;
  for (const target of targets) {
    const maxLen = Math.min(lower.length, target.length - 1);
    for (let len = maxLen; len > best; len--) {
      if (lower.endsWith(target.slice(0, len))) {
        best = len;
        break;
      }
    }
  }
  return best;
}

/**
 * Separates inline `<think>` / `<thinking>` spans from streamed `content` chunks,
 * routing thought text to `onThinking` and visible text to `onDelta`.
 */
export function createThinkingStreamFilter(handlers: {
  onDelta: (text: string) => void;
  onThinking?: (text: string) => void;
}) {
  const OPEN_TAGS = ["<think>", "<thinking>"] as const;
  const CLOSE_TAGS = ["</think>", "</thinking>"] as const;
  let inThink = false;
  let closeTag = "</think>";
  let buf = "";

  const drain = (final: boolean): void => {
    while (buf.length > 0) {
      if (inThink) {
        const lower = buf.toLowerCase();
        const closeIdx = lower.indexOf(closeTag);
        if (closeIdx >= 0) {
          const thought = buf.slice(0, closeIdx);
          if (thought) handlers.onThinking?.(thought);
          buf = buf.slice(closeIdx + closeTag.length).replace(/^\r?\n/, "");
          inThink = false;
          continue;
        }
        if (final) {
          handlers.onThinking?.(buf);
          buf = "";
          return;
        }
        const hold = longestSuffixPrefix(buf, [closeTag]);
        const safe = buf.length - hold;
        if (safe > 0) {
          handlers.onThinking?.(buf.slice(0, safe));
          buf = buf.slice(safe);
        }
        return;
      }

      const lower = buf.toLowerCase();
      let openIdx = -1;
      let matchedTag: (typeof OPEN_TAGS)[number] | "" = "";
      for (const tag of OPEN_TAGS) {
        const idx = lower.indexOf(tag);
        if (idx >= 0 && (openIdx < 0 || idx < openIdx)) {
          openIdx = idx;
          matchedTag = tag;
        }
      }
      if (openIdx >= 0) {
        const before = buf.slice(0, openIdx);
        if (before) handlers.onDelta(before);
        buf = buf.slice(openIdx + matchedTag.length);
        inThink = true;
        closeTag = matchedTag === "<thinking>" ? "</thinking>" : "</think>";
        continue;
      }
      if (final) {
        handlers.onDelta(buf);
        buf = "";
        return;
      }
      const hold = longestSuffixPrefix(buf, OPEN_TAGS);
      const safe = buf.length - hold;
      if (safe > 0) {
        handlers.onDelta(buf.slice(0, safe));
        buf = buf.slice(safe);
      }
      return;
    }
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      buf += chunk;
      drain(false);
    },
    flush() {
      drain(true);
    },
  };
}

/**
 * Suppresses `[TOOL: ...]` and `<tool_call>` markers during live delta
 * streaming to WebSocket clients so tool calls never flash in the chat bubble.
 */
export function createToolMarkupStreamFilter(onDelta: (text: string) => void) {
  const TOOL_PREFIXES = ["[tool:", "<tool_call"] as const;
  let buf = "";
  let dropping: "tool" | "xml" | null = null;

  const drain = (final: boolean): void => {
    while (buf.length > 0) {
      if (dropping === "tool") {
        const end = findToolMarkerEnd(buf, 0);
        if (end < buf.length) {
          buf = buf.slice(end).replace(/^[ \t]*\r?\n?/, "");
          dropping = null;
          continue;
        }
        if (final) buf = "";
        return;
      }
      if (dropping === "xml") {
        const closeIdx = buf.toLowerCase().indexOf("</tool_call>");
        if (closeIdx >= 0) {
          buf = buf.slice(closeIdx + "</tool_call>".length).replace(/^[ \t]*\r?\n?/, "");
          dropping = null;
          continue;
        }
        if (final) buf = "";
        return;
      }

      const toolIdx = buf.toUpperCase().indexOf("[TOOL:");
      const xmlIdx = buf.toLowerCase().indexOf("<tool_call");
      const hasTool = toolIdx >= 0;
      const hasXml = xmlIdx >= 0;
      if (hasTool || hasXml) {
        const useTool = hasTool && (!hasXml || toolIdx <= xmlIdx);
        const idx = useTool ? toolIdx : xmlIdx;
        const visible = buf.slice(0, idx).replace(/[ \t]+$/, "");
        if (visible) onDelta(visible);
        buf = buf.slice(idx);
        dropping = useTool ? "tool" : "xml";
        continue;
      }

      if (final) {
        onDelta(buf);
        buf = "";
        return;
      }
      const hold = longestSuffixPrefix(buf, TOOL_PREFIXES);
      const safe = buf.length - hold;
      if (safe > 0) {
        onDelta(buf.slice(0, safe));
        buf = buf.slice(safe);
      }
      return;
    }
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      buf += chunk;
      drain(false);
    },
    flush() {
      drain(true);
    },
  };
}
