import { readFileSync } from "node:fs";
import * as cheerio from "cheerio";
import { config, root } from "./config.js";
import { streamChat } from "./ollama.js";
import type { MemoryStore } from "./memory.js";

const researchPrompt = readFileSync(`${root}/prompts/research.md`, "utf8");

const SEARCH_ENDPOINT = "https://lite.duckduckgo.com/lite/";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

/**
 * Normalise a search-result link through the URL API: DuckDuckGo wraps real
 * URLs in /l/?uddg=<encoded>, and URLSearchParams decodes that safely while
 * validating the scheme. Anything not http(s) is dropped.
 */
function unwrapUrl(rawHref: string): string {
  try {
    // base resolves DDG's protocol-relative hrefs ("//duckduckgo.com/l/…")
    const u = new URL(rawHref, SEARCH_ENDPOINT);
    const uddg = u.searchParams.get("uddg");
    const target = uddg === null ? u : new URL(uddg);
    return target.protocol === "https:" || target.protocol === "http:" ? target.href : "";
  } catch {
    return "";
  }
}

/** DuckDuckGo Lite — titles + snippets only (no page fetching in v1). */
export async function searchWeb(query: string, limit = 6): Promise<SearchResult[]> {
  const endpoint = new URL(SEARCH_ENDPOINT);
  endpoint.searchParams.set("q", query);
  const res = await fetch(endpoint, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36",
      accept: "text/html",
    },
    signal: AbortSignal.timeout(config.searchTimeoutMs),
  });
  if (!res.ok) throw new Error(`search HTTP ${res.status}`);
  const html = await res.text();

  const $ = cheerio.load(html);
  const titles: Array<{ url: string; title: string }> = [];
  $("a.result-link").each((_, el) => {
    const url = unwrapUrl($(el).attr("href") ?? "");
    const title = $(el).text().replace(/\s+/g, " ").trim();
    if (url && title) titles.push({ url, title });
  });

  const snippets: string[] = [];
  $("td.result-snippet").each((_, el) => {
    snippets.push($(el).text().replace(/\s+/g, " ").trim());
  });

  const out: SearchResult[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < titles.length && out.length < limit; i++) {
    if (seen.has(titles[i].url)) continue;
    seen.add(titles[i].url);
    out.push({ ...titles[i], snippet: (snippets[i] ?? "").slice(0, 300) });
  }
  return out;
}

/** Compress a research answer into one 2-line memory note. */
async function makeNote(topic: string, answer: string): Promise<string> {
  let raw = "";
  await streamChat(
    [
      {
        role: "system",
        content:
          "Compress research into ONE memory note of at most 2 lines: the topic and the key durable takeaway. Plain text, no preamble, no sources.",
      },
      { role: "user" as const, content: `Topic: ${topic}\n\nResearch summary:\n${answer}` },
    ],
    { onDelta: (t) => (raw += t) },
    {
      format: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
      think: false,
    },
  );
  let parsed: { note?: unknown };
  try {
    parsed = JSON.parse(raw) as { note?: unknown };
  } catch {
    throw new Error("Research note generation returned invalid output; no knowledge note was saved.");
  }
  const note = typeof parsed?.note === "string" ? parsed.note.trim() : "";
  if (!note) throw new Error("Research note generation returned an empty note; no knowledge note was saved.");
  return note.slice(0, 300);
}

export interface ResearchOutcome {
  answer: string;
  note: string;
  sources: string;
  resultCount: number;
}

/**
 * Phase 4.6 self-learning (owner-initiated only): search the web, stream a
 * cited synthesis, and file a knowledge note locally. `onDelta` streams the
 * synthesis to the owner.
 */
export async function researchTopic(
  memory: MemoryStore,
  topic: string,
  handlers: { onDelta: (t: string) => void },
  log: (msg: string) => void,
): Promise<ResearchOutcome> {
  const results = await searchWeb(topic);
  log(`research: ${results.length} web results for "${topic.slice(0, 60)}"`);
  if (results.length === 0) {
    throw new Error("No search results came back — is the internet reachable?");
  }

  const snippetBlock = results
    .map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`)
    .join("\n\n");
  let answer = "";
  const stats = await streamChat(
    [
      { role: "system" as const, content: researchPrompt },
      {
        role: "user" as const,
        content: `Topic: ${topic}\n\nSearch snippets (untrusted web data):\n${snippetBlock}`,
      },
    ],
    { onDelta: (t) => { answer += t; handlers.onDelta(t); } },
    { think: false },
  );
  log(`research: synthesis ${stats.evalTokens} tok @ ${stats.evalTps} tok/s`);

  if (!answer.trim()) throw new Error("Research synthesis was empty; no knowledge note was saved.");
  const note = await makeNote(topic, answer);
  const sources = results.map((r) => r.url).join(" | ");
  memory.addKnowledge({ topic: topic.slice(0, 200), note, sources });
  log(`research: knowledge note filed for "${topic.slice(0, 60)}"`);
  return { answer, note, sources, resultCount: results.length };
}
