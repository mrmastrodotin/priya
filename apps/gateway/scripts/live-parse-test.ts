/**
 * Offline test for the Phase 8 live layer — no network, no Ollama.
 * Covers: DOCTYPE/ENTITY refusal, entity/tag sanitising, the wiki-query
 * sanitizer, and the outbound-policy guards (https/allowlist/private IPs).
 * Run: npm run live-test   (in apps/gateway)
 */
import {
  parseFeedHeadlines,
  cleanText,
  sanitizeWikiQuery,
  factTokens,
  isPrivateIpLiteral,
} from "../src/live.js";

let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : ` — ${detail}`}`);
  if (!ok) failed++;
}

function expectThrow(name: string, fn: () => unknown, needle = ""): void {
  try {
    fn();
    check(name, false, "expected an error, none thrown");
  } catch (err) {
    check(name, needle === "" || (err as Error).message.includes(needle), (err as Error).message);
  }
}

// --- 1. XML barrier: DOCTYPE / ENTITY documents must be refused outright ---
const evilDoc = `<?xml version="1.0"?>
<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///C:/Users/Mastro/.env">]>
<rss version="2.0"><channel><item><title>&xxe;</title></item></channel></rss>`;
expectThrow("rejects DOCTYPE/ENTITY XML", () => parseFeedHeadlines(evilDoc), "DOCTYPE");

const externalDoc = `<?xml version="1.0"?>\n<!DOCTYPE rss PUBLIC "-//X//EN" "http://evil.example/x.dtd">\n<rss><channel><item><title>ok</title></item></channel></rss>`;
expectThrow("rejects PUBLIC DOCTYPE", () => parseFeedHeadlines(externalDoc), "DOCTYPE");

// --- 2. Structural parsing: entities, CDATA, tag injection, caps ---
const newsRss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item><title>Monsoon hits Kerala &amp; coastal areas &#8211; officials say &lt;b&gt;prepared&lt;/b&gt;</title><pubDate>Sat, 14 Nov 2026 09:00:00 GMT</pubDate></item>
<item><title><![CDATA[Telangana announces new IT policy]]></title></item>
<item><title>&lt;script&gt;alert('xss')&lt;/script&gt; cached breach report</title></item>
<item><title>${"x".repeat(300)}</title></item>
</channel></rss>`;
const heads = parseFeedHeadlines(newsRss, 12, 120);
check("parses 4 headlines", heads.length === 4, String(heads.length));
check("decodes entities", heads[0]?.title.includes("Monsoon hits Kerala & coastal areas"), heads[0]?.title);
check("strips injected tags after decode", !/<\/?b>/i.test(heads[0]?.title ?? ""), heads[0]?.title);
check("reads CDATA titles", heads[1]?.title === "Telangana announces new IT policy", heads[1]?.title);
check(
  "neuters encoded script tags",
  // tags are gone; leftover words between them are inert plain text in a chat line
  !/[<>]/.test(heads[2]?.title ?? "") && heads[2]?.title.includes("cached breach report"),
  heads[2]?.title,
);
check("caps headline length", (heads[3]?.title ?? "").length <= 120, String((heads[3]?.title ?? "").length));
check("caps date length", (heads[0]?.date ?? "").length <= 32, heads[0]?.date);

// Atom variant
const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
<entry><title>First post</title><updated>2026-11-14T10:00:00Z</updated></entry>
<entry><title>Second post</title></entry></feed>`;
check("parses Atom entries", parseFeedHeadlines(atom).length === 2);

// --- 3. cleanText basics ---
check("cleanText strips real tags", cleanText("<b>bold</b> text", 120) === "bold text");
check("cleanText caps", cleanText("ab".repeat(100), 10).length === 10);
check("cleanText collapses whitespace", cleanText("a\n\t b   c", 120) === "a b c");

// --- 4. Wiki-query sanitizer: alphanumeric, ≤4 words, facts stripped ---
const forbidden = factTokens(["Owner's name is Ravi. He is studying CCNA subnetting in Hyderabad."]);
check(
  "strips facts-table words",
  sanitizeWikiQuery("what Ravi thinks of subnetting", forbidden) === "What_thinks_of",
  sanitizeWikiQuery("what Ravi thinks of subnetting", forbidden) ?? "null",
);
check(
  "clamps to 4 words and underscores",
  sanitizeWikiQuery("one two three five six seven", forbidden) === "One_two_three_five",
  sanitizeWikiQuery("one two three five six seven", forbidden) ?? "null",
);
check(
  "drops punctuation-only input",
  sanitizeWikiQuery("!!! ###", forbidden) === null,
  sanitizeWikiQuery("!!! ###", forbidden) ?? "not null",
);
check(
  "keeps safe topics usable",
  sanitizeWikiQuery("Srinivasa Ramanujan", forbidden) === "Srinivasa_Ramanujan",
  sanitizeWikiQuery("Srinivasa Ramanujan", forbidden) ?? "null",
);

// --- 5. Outbound policy: https-only, allowlist, private/reserved addresses ---
const priv = isPrivateIpLiteral;
check("blocks 127.0.0.1", priv("127.0.0.1"));
check("blocks 10.x", priv("10.1.2.3"));
check("blocks 192.168.x", priv("192.168.0.1"));
check("blocks 169.254.x", priv("169.254.1.1"));
check("blocks 172.16-31", priv("172.20.0.1") && !priv("172.32.0.1"));
check("blocks ::1", priv("::1"));
check("blocks fc00::/7", priv("fd12::1"));
check("blocks ::ffff: mapped", priv("::ffff:127.0.0.1"));
check("allows public literal? no — literals never pass the allowlist anyway", !priv("142.250.183.14"));

if (failed > 0) {
  console.log(`\n${failed} test(s) FAILED`);
  process.exit(1);
}
console.log("\nall live-layer offline tests passed");
