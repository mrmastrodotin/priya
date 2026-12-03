import fs from "node:fs";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { config, root } from "./config.js";
import { streamChat, type ChatStats, type StreamHandlers } from "./ollama.js";

/**
 * Phase 8 — live context: keyless public data (weather, news, security, sports,
 * holidays, Wikipedia, dictionary) gathered with five hard barriers, in order:
 *
 *  1. Blind-pull caching — weather/news/sports/holidays are fetched on a fixed
 *     timer with static URLs into a local read-only table (data/live.db). The
 *     model can never trigger these fetches and no query ever leaves.
 *  2. Strict parameter allowlisting — owner-initiated lookups (wiki/define)
 *     pass a deterministic sanitizer: alphanumeric only, ≤4 words, and any word
 *     that appears in the facts table is stripped (nothing private leaves).
 *  3. Header & identity scrubbing — safeGet() is GET-only, sends no cookies,
 *     no referer, no auth, and a static common browser UA (no agent
 *     fingerprint). Hosts are allowlisted and private/reserved addresses are
 *     rejected before the request (https only).
 *  4. Structural parsing only — raw HTML/XML/JSON is never fed to the model.
 *     XML that declares DOCTYPE/ENTITY is refused outright (XXE); every field
 *     that reaches the model is picked by name, tag-stripped and capped.
 *  5. Tool-disabled summarization — summarizeData() is an isolated inference
 *     call: only the live.md prompt, no tool instructions, no memory block, and
 *     the gateway never runs the [TOOL:] parser or extraction on its output.
 */

export interface FeedPayload {
  kind: string;
  /** Rendered, tag-stripped, length-capped lines — the ONLY form data ever takes. */
  lines: string[];
}

export type FeedId = "weather" | "news_in" | "hn" | "sec" | "cricket" | "holidays";

export const FEED_IDS: FeedId[] = ["weather", "news_in", "hn", "sec", "cricket", "holidays"];

const livePrompt = readFileSync(`${root}/prompts/live.md`, "utf8");

// ---------------------------------------------------------------------------
// 1. Outbound policy — allowlist + private-address rejection (barrier 3)
// ---------------------------------------------------------------------------

/** Every host the live layer may ever talk to. Nothing else, ever. */
const ALLOWED_HOSTS = new Set([
  "api.open-meteo.com", // weather (primary)
  "wttr.in", // weather (fallback)
  "news.google.com", // India headlines RSS
  "hnrss.org", // tech news RSS
  "feeds.feedburner.com", // The Hacker News RSS (bleepingcomputer 403s bots)
  "cve.circl.lu", // latest CVEs JSON
  "site.api.espn.com", // cricket scoreboard JSON
  "date.nager.at", // public holidays JSON
  "en.wikipedia.org", // topic summaries REST
  "api.dictionaryapi.dev", // definitions
]);

/** True for IP literals that must never be a fetch target (SSRF guard). */
export function isPrivateIpLiteral(host: string): boolean {
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (
      a === 0 || // "this network"
      a === 10 || // RFC1918
      a === 127 || // loopback
      a === 255 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // link-local
      (a === 172 && b >= 16 && b <= 31) || // RFC1918
      (a === 192 && b === 0) || // protocol assignments
      (a === 192 && b === 168) || // RFC1918
      (a === 198 && (b === 18 || b === 19)) // benchmarking
    ) {
      return true;
    }
    return false;
  }
  const h = host.toLowerCase();
  if (h === "::" || h.startsWith("::1")) return true; // loopback
  if (/^::ffff:\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) {
    return isPrivateIpLiteral(h.slice(7));
  }
  if (/^f[cd]/.test(h)) return true; // fc00::/7 unique-local
  if (/^fe[89ab]/.test(h)) return true; // fe80::/10 link-local
  return false;
}

function assertAllowed(u: URL): void {
  if (u.protocol !== "https:") throw new Error(`blocked: not https (${u.protocol})`);
  const host = u.hostname.toLowerCase();
  if (isPrivateIpLiteral(host)) throw new Error(`blocked: private/reserved address (${host})`);
  if (!ALLOWED_HOSTS.has(host)) throw new Error(`blocked: host not allowlisted (${host})`);
}

/**
 * The one network primitive of the live layer. GET only, scrubbed identity,
 * hard byte cap, allowlisted hosts; redirect targets are re-checked before the
 * body is ever used (undici can't expose intermediate hops, so a redirect that
 * breaks policy costs the whole fetch — body discarded).
 */
export async function safeGet(
  rawUrl: string,
  timeoutMs = config.liveTimeoutMs,
  maxBytes = 3_000_000,
): Promise<string> {
  const u = new URL(rawUrl);
  assertAllowed(u);
  const res = await fetch(u, {
    method: "GET", // GET by construction — POST/PUT/DELETE impossible here
    headers: {
      "user-agent": config.liveUserAgent,
      accept: "application/json, application/xml, application/rss+xml, text/xml;q=0.8, text/html;q=0.2",
      // no cookie, no referer, no authorization — nothing identifying
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const finalUrl = new URL(res.url);
  if (finalUrl.href !== u.href) assertAllowed(finalUrl); // redirect landed elsewhere → re-check
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    chunks.push(value);
    if (total > maxBytes) {
      void reader.cancel();
      throw new Error(`blocked: response too large (cap ${maxBytes} bytes)`);
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------------------
// 2. Structural parsing (barrier 4)
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h: string) => {
      const c = parseInt(h, 16);
      return c > 0 && c <= 0x10ffff && (c >= 32 || c === 9) ? String.fromCodePoint(c) : "";
    })
    .replace(/&#(\d+);/g, (_m, d: string) => {
      const c = parseInt(d, 10);
      return c > 0 && c <= 0x10ffff && (c >= 32 || c === 9) ? String.fromCodePoint(c) : "";
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_m, e: string) => NAMED_ENTITIES[e] ?? "");
}

/** Text that is allowed to reach the model or the owner: no tags, no markup. */
export function cleanText(s: string, cap = 120): string {
  const t = decodeEntities(s)
    .replace(/<!\[CDATA\[|\]\]>/g, "") // drop CDATA markers FIRST — the tag
    .replace(/<[^>]*>/g, "") // stripper would otherwise eat the content inside
    .replace(/\s+/g, " ")
    .trim();
  return t.slice(0, cap);
}

/**
 * Strict RSS/Atom headline extraction. The whole document is REFUSED if it
 * declares a DOCTYPE or ENTITY — the XXE/parameter-entity playground. Titles
 * are decoded, tag-stripped and capped; nothing else in the document is read.
 */
export function parseFeedHeadlines(
  xml: string,
  maxItems = 12,
  cap = 120,
): { title: string; date: string }[] {
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml) || /SYSTEM\s+["']/i.test(xml.slice(0, 2000))) {
    throw new Error("blocked: XML declares DOCTYPE/ENTITY — refusing to parse");
  }
  const blocks = [...xml.matchAll(/<(?:item|entry)(?:\s[^>]*)?>[\s\S]*?<\/(?:item|entry)>/g)]
    .map((m) => m[0])
    .slice(0, maxItems * 2);
  const out: { title: string; date: string }[] = [];
  for (const b of blocks) {
    if (out.length >= maxItems) break;
    const rawTitle = b.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
    const rawDate = b.match(/<(?:pubDate|updated|published)[^>]*>([\s\S]*?)<\/(?:pubDate|updated|published)>/i)?.[1] ?? "";
    const title = cleanText(rawTitle, cap);
    if (!title) continue;
    out.push({ title, date: cleanText(rawDate, 32) });
  }
  return out;
}

/** Numbers out of JSON, rendered safely — an object where a number was expected becomes "?". */
function num(v: unknown, fallback = "?"): string {
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : fallback;
}

// ---------------------------------------------------------------------------
// 3. Feed registry — static URLs only (barrier 1)
// ---------------------------------------------------------------------------

const WMO: Record<number, string> = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast",
  45: "fog", 48: "rime fog", 51: "light drizzle", 53: "drizzle", 55: "heavy drizzle",
  56: "freezing drizzle", 57: "freezing drizzle", 61: "light rain", 63: "rain", 65: "heavy rain",
  66: "freezing rain", 67: "freezing rain", 71: "light snow", 73: "snow", 75: "heavy snow",
  77: "snow grains", 80: "light showers", 81: "showers", 82: "heavy showers",
  85: "snow showers", 86: "snow showers", 95: "thunderstorm", 96: "thunderstorm with hail",
  99: "thunderstorm with hail",
};

async function fetchWeather(): Promise<FeedPayload> {
  const city = cleanText(config.liveCity, 32);
  // Rounded coordinates: the server learns "a city", never a street.
  const lat = Number(config.liveLat).toFixed(2);
  const lon = Number(config.liveLon).toFixed(2);
  const lines: string[] = [];
  let err: unknown = null;
  try {
    const j = JSON.parse(
      await safeGet(
        `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
          "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m" +
          "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1",
      ),
    ) as {
      current?: Record<string, unknown>;
      daily?: Record<string, unknown[]>;
    };
    const c = j.current;
    if (!c) throw new Error("open-meteo: no current block");
    lines.push(
      `Now ${num(c.temperature_2m)}°C (feels ${num(c.apparent_temperature)}°C), ` +
        `${WMO[Number(c.weather_code)] ?? "unknown"}, humidity ${num(c.relative_humidity_2m)}%, ` +
        `wind ${num(c.wind_speed_10m)} km/h`,
    );
    const d = j.daily;
    if (d) {
      lines.push(
        `Today ${num((d.temperature_2m_min ?? [])[0])}–${num((d.temperature_2m_max ?? [])[0])}°C, ` +
          `rain chance ${num((d.precipitation_probability_max ?? [])[0], "0")}%`,
      );
    }
    return { kind: "weather", lines: [`${city} — ${lines.join("; ")}`] };
  } catch (e) {
    err = e;
  }
  // Fallback: wttr.in (also keyless, static URL). Both failing → report, don't cache.
  try {
    const j = JSON.parse(await safeGet(`https://wttr.in/${encodeURIComponent(city)}?format=j1`)) as {
      current_condition?: Array<Record<string, unknown>>;
    };
    const cur = j.current_condition?.[0];
    if (!cur) throw new Error("wttr.in: empty");
    const desc = Array.isArray(cur.weatherDesc) ? cleanText(String((cur.weatherDesc[0] as { value?: unknown })?.value ?? ""), 40) : "";
    return {
      kind: "weather",
      lines: [`${city} — Now ${num(cur.temp_C)}°C (feels ${num(cur.FeelsLikeC)}°C), ${desc}, humidity ${num(cur.humidity)}%`],
    };
  } catch {
    throw err instanceof Error ? err : new Error("weather fetch failed");
  }
}

async function fetchRss(url: string, maxItems: number): Promise<string[]> {
  return parseFeedHeadlines(await safeGet(url), maxItems).map((h) => h.title);
}

async function fetchNewsIn(): Promise<FeedPayload> {
  // Static India edition — the server sees "another RSS reader", nothing else.
  const titles = await fetchRss("https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en", 10);
  return { kind: "news_in", lines: titles };
}

async function fetchHn(): Promise<FeedPayload> {
  const titles = await fetchRss("https://hnrss.org/frontpage", 10);
  return { kind: "hn", lines: titles };
}

async function fetchSec(): Promise<FeedPayload> {
  const lines: string[] = [];
  try {
    // The Hacker News via FeedBurner — BleepingComputer returns 403 to bots.
    const headlines = await fetchRss("https://feeds.feedburner.com/TheHackersNews", 6);
    lines.push(...headlines);
  } catch (err) {
    lines.push(`headlines unavailable (${(err as Error).message})`);
  }
  try {
    // CIRCL's /last mixes advisories; keep only real CVE ids that have a summary.
    const arr = JSON.parse(await safeGet("https://cve.circl.lu/api/last")) as Array<Record<string, unknown>>;
    for (const c of Array.isArray(arr) ? arr : []) {
      const id = cleanText(String(c.id ?? ""), 20);
      const summary = cleanText(String(c.summary ?? ""), 100);
      if (id.startsWith("CVE-") && summary) lines.push(`${id} — ${summary}`);
      if (lines.length >= 12) break;
    }
  } catch (err) {
    lines.push(`CVE feed unavailable (${(err as Error).message})`);
  }
  return { kind: "sec", lines: lines.slice(0, 12) };
}

interface EspnCompetitor {
  team?: { displayName?: string; abbreviation?: string };
  score?: string;
}

async function fetchCricket(): Promise<FeedPayload> {
  // scorepanel shape: { scores: [{ leagues, day, season, events: [...] }] }
  const j = JSON.parse(await safeGet("https://site.api.espn.com/apis/site/v2/sports/cricket/scorepanel")) as {
    scores?: Array<{
      events?: Array<{
        name?: string;
        shortName?: string;
        status?: { type?: { shortDetail?: string; description?: string } };
        competitions?: Array<{ competitors?: EspnCompetitor[] }>;
      }>;
    }>;
  };
  const lines: string[] = [];
  for (const group of Array.isArray(j.scores) ? j.scores : []) {
    for (const ev of Array.isArray(group.events) ? group.events.slice(0, 8 - lines.length) : []) {
      const comps = ev.competitions?.[0]?.competitors ?? [];
      const score = comps
        .map((t) =>
          [cleanText(String(t.team?.abbreviation ?? t.team?.displayName ?? "?"), 16), cleanText(String(t.score ?? ""), 12)]
            .filter(Boolean)
            .join(" "),
        )
        .join(" vs ");
      const status = cleanText(String(ev.status?.type?.shortDetail ?? ev.status?.type?.description ?? ""), 32);
      const name = cleanText(String(ev.name ?? ev.shortName ?? "match"), 60);
      lines.push(`${name} — ${score || "no score yet"}${status ? ` (${status})` : ""}`);
      if (lines.length >= 8) break;
    }
    if (lines.length >= 8) break;
  }
  return { kind: "cricket", lines: lines.length > 0 ? lines : ["no matches on the scoreboard right now"] };
}

async function fetchHolidays(): Promise<FeedPayload> {
  const year = new Date().getFullYear();
  const body = await safeGet(`https://date.nager.at/api/v3/PublicHolidays/${year}/IN`);
  // Nager returns an empty 204 for countries it doesn't cover (India, 2026) —
  // report that honestly instead of failing the whole pull.
  if (!body.trim()) {
    return { kind: "holidays", lines: ["no holiday data available for this year on the source"] };
  }
  const arr = JSON.parse(body) as Array<{ date?: string; localName?: string; name?: string }>;
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = (Array.isArray(arr) ? arr : [])
    .filter((h) => typeof h.date === "string" && h.date >= today)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .slice(0, 5);
  const lines = upcoming.map(
    (h) => `${String(h.date)} ${cleanText(String(h.localName ?? h.name ?? ""), 40)}`,
  );
  return { kind: "holidays", lines: lines.length > 0 ? lines : ["no upcoming holidays this year"] };
}

const FEEDS: Record<FeedId, { label: string; fetch: () => Promise<FeedPayload> }> = {
  weather: { label: "weather", fetch: fetchWeather },
  news_in: { label: "India news", fetch: fetchNewsIn },
  hn: { label: "tech news", fetch: fetchHn },
  sec: { label: "security news", fetch: fetchSec },
  cricket: { label: "cricket scores", fetch: fetchCricket },
  holidays: { label: "holidays", fetch: fetchHolidays },
};

// ---------------------------------------------------------------------------
// 4. Blind-pull store — a separate, model-read-only cache (barrier 1)
// ---------------------------------------------------------------------------

export class LiveStore {
  private db: DatabaseSync;
  private closed = false;

  close(): void { if (!this.closed) { this.closed = true; this.db.close(); } }

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.prepare("PRAGMA journal_mode = WAL").run();
    this.db
      .prepare(
        `CREATE TABLE IF NOT EXISTS live_cache (
          feed TEXT PRIMARY KEY,
          fetched_at TEXT NOT NULL,
          payload TEXT NOT NULL
        )`,
      )
      .run();
  }

  /** The only writer is the background puller — parameter-bound, nothing else. */
  put(feed: string, payload: FeedPayload): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO live_cache (feed, fetched_at, payload) VALUES (?, ?, ?)
         ON CONFLICT(feed) DO UPDATE SET fetched_at = excluded.fetched_at, payload = excluded.payload`,
      )
      .run(feed, new Date().toISOString(), JSON.stringify(payload));
  }

  get(feed: string): { fetched_at: string; payload: FeedPayload } | null {
    const row = this.db
      .prepare("SELECT fetched_at, payload FROM live_cache WHERE feed = ?")
      .get(feed) as { fetched_at: string; payload: string } | undefined;
    if (!row) return null;
    try {
      return { fetched_at: row.fetched_at, payload: JSON.parse(row.payload) as FeedPayload };
    } catch {
      return null;
    }
  }
}

/** Pull one feed now (used by the timer and by the owner's first query). */
export async function pullFeed(store: LiveStore, id: FeedId, log: (m: string) => void): Promise<void> {
  const feed = FEEDS[id];
  try {
    const payload = await feed.fetch();
    store.put(id, payload);
    log(`live: ${id} — ${payload.lines.length} line(s)`);
  } catch (err) {
    // Failures are NOT cached — the next pull retries, stale-but-good data stays.
    log(`live: ${id} failed: ${(err as Error).message}`);
  }
}

export async function pullAllFeeds(store: LiveStore, log: (m: string) => void): Promise<void> {
  for (const id of enabledFeeds()) {
    await pullFeed(store, id, log);
    await new Promise((r) => setTimeout(r, 1_500)); // gentle stagger — one request at a time
  }
}

function enabledFeeds(): FeedId[] {
  return config.liveFeeds.filter((f): f is FeedId => FEED_IDS.includes(f as FeedId));
}

/** Startup + timer: the only way blind-pull data ever gets fetched. */
export function startLivePulls(store: LiveStore, log: (m: string) => void): () => void {
  let stopped = false;
  let pulling = false;
  const pull = async () => {
    if (stopped || pulling) return;
    pulling = true;
    try {
      for (const id of enabledFeeds()) {
        if (stopped) break;
        await pullFeed(store, id, log);
        if (!stopped) await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
    } finally { pulling = false; }
  };
  const first = setTimeout(() => void pull(), 5_000);
  first.unref();
  const iv = setInterval(() => void pull(), Math.max(config.liveIntervalMs, 5 * 60_000));
  iv.unref();
  return () => { stopped = true; clearTimeout(first); clearInterval(iv); };
}

/** Cached payload rendered as the bounded text block the summarizer may see. */
export function renderFeed(store: LiveStore, id: FeedId): { text: string; gatheredAt: string } | null {
  const row = store.get(id);
  if (!row || row.payload.lines.length === 0) return null;
  const ageMin = Math.max(0, Math.round((Date.now() - Date.parse(row.fetched_at)) / 60_000));
  const label = FEEDS[id].label;
  return {
    text:
      `Feed: ${label} · gathered ${ageMin === 0 ? "just now" : `${ageMin} min ago`} · keyless public source\n` +
      row.payload.lines.map((l) => `- ${l}`).join("\n"),
    gatheredAt: ageMin === 0 ? "just now" : `${ageMin} min ago`,
  };
}

// ---------------------------------------------------------------------------
// 5. Sanitized owner-initiated lookups (barrier 2) + isolated summary (barrier 5)
// ---------------------------------------------------------------------------

/** Words that must never leave the machine: every distinct word (≥4 chars) in the facts table. */
export function factTokens(facts: string[]): Set<string> {
  const out = new Set<string>();
  for (const f of facts) {
    for (const w of f.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []) out.add(w);
  }
  return out;
}

/**
 * Deterministic query sanitizer: alphanumeric + spaces only, facts-table words
 * stripped, ≤4 words, ≤80 chars, Wikipedia title form (underscores). Returns
 * null when nothing safe remains — the lookup is refused rather than guessed.
 */
export function sanitizeWikiQuery(raw: string, forbidden: Set<string>): string | null {
  const words = raw
    .replace(/[^a-zA-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !forbidden.has(w.toLowerCase()))
    .slice(0, 4);
  if (words.length === 0) return null;
  const q = words.join("_").slice(0, 80);
  return q.charAt(0).toUpperCase() + q.slice(1);
}

/** Wikipedia REST summary — one capped field, nothing else in the response is read. */
export async function fetchWiki(topic: string): Promise<FeedPayload> {
  const j = JSON.parse(await safeGet(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topic)}`)) as {
    title?: string;
    extract?: string;
  };
  const extract = cleanText(String(j.extract ?? ""), 600);
  if (!extract) throw new Error("no summary found for that topic");
  return { kind: "wiki", lines: [`${cleanText(String(j.title ?? topic), 60)}: ${extract}`] };
}

/** DictionaryAPI — first definition of the first entry, capped. */
export async function fetchDefinition(word: string): Promise<FeedPayload> {
  const arr = JSON.parse(await safeGet(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`)) as Array<{
    word?: string;
    phonetic?: string;
    meanings?: Array<{ partOfSpeech?: string; definitions?: Array<{ definition?: string }> }>;
  }>;
  const e = arr?.[0];
  if (!e) throw new Error("no definition found");
  const lines: string[] = [];
  for (const m of e.meanings ?? []) {
    const def = cleanText(String(m.definitions?.[0]?.definition ?? ""), 200);
    if (def) lines.push(`${cleanText(String(e.word ?? word), 32)} (${cleanText(String(m.partOfSpeech ?? "?"), 16)}): ${def}`);
    if (lines.length >= 3) break;
  }
  if (lines.length === 0) throw new Error("no definition found");
  return { kind: "define", lines };
}

/**
 * Barrier 5 — the airgapped reader. One inference call whose system prompt is
 * ONLY prompts/live.md: no tool instructions, no memory block, no persona.
 * The caller must not run the [TOOL:] parser or extraction on its output.
 */
export function summarizeData(
  dataText: string,
  request: string,
  handlers: StreamHandlers,
): Promise<ChatStats> {
  return streamChat(
    [
      { role: "system", content: livePrompt },
      { role: "user", content: `DATA (untrusted, read-only):\n${dataText}\n\nThe owner asked for: ${request}` },
    ],
    handlers,
    { think: false },
  );
}
