# 11 · Developer Guide

For anyone (including future-you) touching the code. Explains what was built, how every piece works, and where to change things.
Status: **P0–P8 built** (2026-11-15; Aim verified in [10-milestone-check.md](10-milestone-check.md), live data in [12-live-data.md](12-live-data.md)).

---

## 1. What Priya is

A private, **local-first personal AI companion** that grows with its owner:

- **One brain** — a local Ollama model (`gemma-4-E4B-it`) behind one Node.js gateway.
- **Three memory layers** — profile facts, an episodic diary, and a self-learned knowledge base — all in one SQLite file on the owner's disk. Plus reminders and document RAG (Phase 7).
- **Text + voice** — a web UI with a mic button; STT/TTS from a small Python service.
- **Tutor** — `explain …` (example-first teaching), `quiz me on …` (graded quiz loop), and uploaded-document lessons with RAG-grounded teaching and exams.
- **Self-learning** — `research <topic>`: web search → cited answer → knowledge note she recalls later.
- **Live context** — `weather`, `news`, `cricket`, `holidays`, `wiki <topic>`, `define <word>` from keyless public feeds, blind-pulled on a timer (Phase 8, see [12-live-data.md](12-live-data.md)).
- **Tools & skills** — `create_doc`, `send_whatsapp`, MCP servers, and skills she writes herself into `prompts/skills/`.
- **Nothing private leaves the laptop.** No cloud, no API keys, no telemetry, no queries in outbound feeds. All services bind `127.0.0.1`.

The product is the **memory system** — if time runs short, the diary is cut before the extractor. Extraction + profile memory is Priya; everything else is polish.

---

## 2. Architecture — four boxes, one data folder

```
┌─────────────┐   HTTP      ┌──────────────────┐   /api/chat   ┌─────────┐
│  Browser UI │ ──────────▶ │  Gateway (Node)  │ ────────────▶ │ Ollama  │
│  web/*.html │ ◀────────── │  apps/gateway    │ ◀──────────── │ (brain) │
└─────────────┘  WebSocket │  :3000           │               │ :11434  │
                           │                  │ /api/embed    └─────────┘
                           │                  │
                           │        ┌─────────▼─────────┐
                           │        │  Voice service    │
                           │        │  services/voice   │
                           │        │  FastAPI :8100    │
                           │        └───────────────────┘
                           │
                           ▼
                 data/priya.db  (SQLite: facts, episodes, knowledge)
                 backups/       (nightly copies, 14 days kept)
```

- The **gateway is the only stateful server**: sessions (in-memory), memory (SQLite), tools, skills.
- The **browser** is a static HTML page served by the gateway; all AI traffic goes over one WebSocket (`ws://…/`, JSON messages).
- **Ollama** hosts both the chat model and the embedding model (`all-minilm:l6-v2`, 384 dims).
- The **voice service** is FastAPI (Python): `/stt` = faster-whisper small (int8, CPU), `/tts` = Pocket TTS with the locked voice `models/voices/priya.safetensors`.

---

## 3. Repo layout

```
D:\priya\
├── apps/gateway/          # The whole backend (Node 20+, TypeScript, tsx)
│   ├── src/
│   │   ├── index.ts       # HTTP + WebSocket server, orchestration (~620 lines, the hub)
│   │   ├── config.ts      # .env loader (no dependency) + all settings, normalised
│   │   ├── ollama.ts      # streaming /api/chat client with stats (tok/s, first-token ms)
│   │   ├── session.ts     # working memory: last 20 turns per WebSocket connection
│   │   ├── memory.ts      # MemoryStore: SQLite + sqlite-vec + FTS5 (~550 lines)
│   │   ├── extract.ts     # Phase 3: idle-time fact extraction (structured output)
│   │   ├── diary.ts       # Phase 4: episode summaries + hybrid semantic recall
│   │   ├── embeddings.ts  # /api/embed client + cosine
│   │   ├── research.ts    # Phase 4.6: DDG Lite search → fetch → cited answer → note
│   │   ├── tools.ts       # tool registry, [TOOL: …] parsing, create_doc / send_whatsapp
│   │   ├── skills.ts      # skill registry (prompts/skills/*.md) + self-drafting
│   │   ├── mcp.ts         # MCP clients (stdio + remote HTTP) → tools mcp.<server>.<tool>
│   │   ├── documents.ts   # Phase 7/9 RAG: MarkItDown bridge (unified single-shot → Markdown; LangChain loaders as fallback) + splitter + OllamaEmbeddings; storage/retrieval on our SQLite
│   │   ├── live.ts        # Phase 8: keyless blind-pull feeds, sanitizers, airgapped reader
│   │   └── consolidate.ts # Phase 6 nightly: dedupe, decay, backup, prune
│   └── scripts/           # smoke/ws tests, benchmark, nightly-job, restore-backup,
│                          #   live-parse-test (offline), live-probe (real network)
├── services/voice/
│   ├── main.py            # FastAPI: /health /stt /tts
│   └── telugu-bench.py    # STT benchmark harness (why whisper small won)
├── web/
│   ├── index.html         # chat UI (WebSocket client, mic, audio playback)
│   ├── dashboard.html     # console: health + memory inspector (facts, diary, docs, notes, reminders)
│   ├── memory.html        # superseded — /memory redirects to /dashboard
│   ├── app.css            # the design system — tokens + components (no CDN, no build)
│   └── app.js             # shared runtime: fetch, toasts, status pill, nav state
├── prompts/               # persona, teaching, quiz, extractor, diary, research,
│                          #   live (airgapped reader) + skills/
├── data/                  # priya.db (+ WAL) and exports/ — ALL of Priya's state;
│                          #   live.db — blind-pull feed cache (separate, model-read-only)
├── backups/               # <date>/ copies of data/, pruned to 14 days
├── models/voices/priya.safetensors   # locked TTS voice state
└── .docs/                 # design decisions, benchmarks, roadmap, this guide
```

---

## 4. The gateway, module by module

### `index.ts` — orchestration hub
One HTTP server + one WebSocketServer. Everything routes through `ws.on("message")`:

1. **Command patterns** (regex, matched before LLM work):
   - `forget this conversation` → clears pending exchanges, disables extraction for the session.
   - `quiz me [on topic]` / `stop quiz` → tutor mode flags.
   - `research <topic>` → bypasses normal chat, runs `researchTopic()`.
   - `remind me …` → deterministic clock arithmetic first (`parseReminderFast`), LLM extraction as fallback; `show reminders` / `cancel reminder #id`.
   - `documents` / `use document <name>` → Phase 7 active-document switch.
   - `weather` · `news` · `tech news` · `security news` · `cricket` · `holidays` → blind-pull feed summaries (isolated call, Phase 8).
   - `wiki <topic>` / `define <word>` → sanitized owner-initiated lookups (isolated call, Phase 8).
   - `use skill <name>` / `learn skill <name> — <what it does>`.
2. **Voice messages** `{type:"voice", audio:<base64>}` → POST to voice service `/stt` → becomes a normal chat message. The transcribed text gets a `spoke=true` flag so the reply is later spoken.
3. **Chat flow** → `buildMessages()` (system + working history + user) → `streamChat()` deltas pushed as `{type:"delta"}`.
4. **Tool loop** — up to 2 rounds: parse `[TOOL: name {json}]` from the reply, run it, feed the result back so the model continues. The `[TOOL:…]` marker is stripped before the reply is stored/said.
5. **TTS after `done`** — if the user spoke, POST the cleaned reply (markdown stripped, ≤800 chars) to `/tts`, send WAV back as `{type:"speak", audio}`. Non-fatal.
6. **Growth loop** — the exchange goes to `pending[]`; after `EXTRACT_IDLE_MS` (20 s) of quiet, extraction + diary run. The timer is *not* cancelled on disconnect (owner may close the tab right after chatting).
7. **Nightly tick** — a 15-min `setInterval` fires `consolidateMemory()` once per day at `NIGHTLY_HOUR` (03:00).

Small-model reliability tricks baked in here:
- `toolHint()` appends "(Use the create_doc tool for this.)" to the *user* message — explicit hints work better than prompt-only instructions with small models.
- Recall failures (embed, vec) are caught and logged; chat never dies because memory plumbing hiccuped.

### `memory.ts` — MemoryStore (the heart)
SQLite via `node:sqlite` (`DatabaseSync`), WAL mode, with optional extensions that degrade gracefully:

| Table | Contents |
|---|---|
| `facts` | category, fact, confidence, importance, source, `source_chat`, `superseded_by`, timestamps |
| `episodes` | summary, embedding BLOB, kind, `recall_count`, `vec_rowid` |
| `knowledge` | topic, note, sources JSON, learned_at |
| `vec_episodes` | sqlite-vec float[384] index (semantic recall) |
| `fts_episodes`, `fts_knowledge` | FTS5 keyword indexes |

- **Categories**: `profile, interest, study, doing, like, routine, goal`.
- **Supersede, not delete**: correcting a fact marks the old row `superseded_by` — history is never silently destroyed.
- **Recall = hybrid**: sqlite-vec similarity + FTS5 keyword match + recency decay (half-life 45 days), min-similarity 0.35. If sqlite-vec/FTS5 can't load, an in-node cosine scan over all embeddings is the fallback — recall always works.
- `recallBlock()` renders the profile-facts system-prompt block; `knowledgeCandidates()` pulls self-learned notes matching the query.

### `extract.ts` — the extractor (Phase 3)
- Uses **Ollama structured output** (`format:` = JSON schema, grammar-constrained — the model cannot emit malformed JSON).
- Input: the chunk of exchanges; output: `{facts: [{category, fact, importance, confidence, supersedes?}]}`.
- **Auto-supersede is OFF by default** (`EXTRACT_SUPERSEDE=false`): in testing the small model hallucinated a cross-category supersede (replaced the owner's name with a study fact). Owner corrections via `/memory` are the safe path.
- Token-overlap helper (`overlapScore`) also feeds the nightly near-duplicate merge.

### `diary.ts` — episodic memory (Phase 4)
- One LLM call per chunk → one dated **episode summary** (structured output, same trick as extraction), embedded and stored.
- `recallEpisodes()` scores: vector sim + FTS + recency decay; top N injected into the system prompt as "Episodes you remember from past conversations" — the model is told to *reference naturally, not recite*.

### `research.ts` — self-learning (Phase 4.6)
- Search: **DuckDuckGo Lite** (titles + snippets only, no page fetching in v1), links unwrapped from DDG's `/l/?uddg=` wrapper, non-http(s) dropped.
- Fetch + cheerio → text; then one cited answer streamed to the owner; the note is filed into `knowledge` and surfaced in later chats ("From your past research").
- Gated by `SEARCH_ENABLED`; triggered *only* by the owner's `research <topic>` — Priya never goes online on her own.

### `tools.ts` + `mcp.ts` + `skills.ts` (Phase 4.7)
- **Tool protocol**: the model ends a reply with one line `[TOOL: tool_name {"arg": "value"}]`. Deliberately crude — small models follow it far more reliably than native function-calling formats. Gateway runs at most one action, then feeds `TOOL … result:` back for a continuation. Repeated markers in that continuation are not executed.
- **Native tools**: `create_doc` (writes to `data/exports/`), `send_whatsapp` (CallMeBot API when configured; else returns a `wa.me` link fallback that gets shown to the owner).
- **MCP**: `MCP_SERVERS="name=command args;…"` → stdio clients; tools merge in as `mcp.<server>.<tool>`. Connect is background, never blocks startup.
- **Skills**: markdown files in `prompts/skills/` (`# name`, `description:`, body). `learn skill` asks the LLM to draft a new one (schema-checked) and saves it; `use skill <name>` injects its body as an ACTIVE block for one exchange.

### `documents.ts` — document RAG (Phase 7/9)
- **Unified single-shot ingestion (Phase 9)**: every non-plain-text upload goes through one Python spawn — `scripts/convert_document.py` (Microsoft **MarkItDown**) → Markdown. Digital text extracts directly (pdfminer/mammoth/python-pptx/openpyxl); scanned pages and embedded images are OCR'd by the `markitdown-ocr` plugin, which renders them and reads them through **Ollama's OpenAI-compatible endpoint with a local vision model** (`minicpm-v4.6:1b`; selected over Moondream after local comparison; chat brain untouched). No cloud, no keys — nothing leaves the machine. The LangChain.js loaders remain as an automatic fallback when the bridge environment is missing.
- Markdown → `RecursiveCharacterTextSplitter` → `OllamaEmbeddings` (same local Ollama); chunks and embeddings stored in `priya.db` via MemoryStore — conversion/embedding are replaceable layers, storage + retrieval stay on our SQLite hybrid.
- Upload via the composer (`POST /api/documents`, base64 body, 25 MiB cap). **Ordinary chat searches all stored documents automatically** using semantic cosine + FTS5/token matching. `use document <name or #id>` is an explicit focus; `use all documents` clears it. Reset/reconnect default to library mode. The latest upload only resolves phrases such as “this document”/“teach this lesson.” Retrieved evidence includes filename/chunk citations and is not allowed to issue tool instructions.
- Imports retain Markdown structure and embed in batches of 32. Accepted documents are indexed completely; `DOC_MAX_CHUNKS` (default 4000) rejects oversized imports before embedding instead of silently keeping the first 400. The file and each import live in a unique isolated directory; Python runs with `-I` in a trusted working directory. Database rows/indexes commit transactionally; failures remove only the failed import directory.
- OCR output is **unverified**, including apparently successful responses. Conversion warnings and status persist in document metadata and are visible in upload/dashboard status. The live Moondream known-text probe on 2026-11-16 invented scene details; it is not certified OCR. Confirm financial, clinical and research figures against the original. Missing dependencies/OCR/scaffold errors are surfaced rather than presented as verified full-page extraction.
- Knobs: `DOC_OCR` (default on), `OLLAMA_OCR_MODEL` (`minicpm-v4.6:1b`), `DOC_CONVERT_TIMEOUT_MS` (180 s), `DOC_MAX_CHUNKS` (4000), `DOC_RECALL_CHUNKS` (4), `DOC_RECALL_MIN_SIM` (0.35), `PRIYA_PYTHON`, `PRIYA_DATA_DIR`, `PRIYA_BACKUPS_DIR`. Install: `pip install "markitdown[pdf,docx,pptx,xlsx,xls]" markitdown-ocr openai`.

### `recall.ts` + `review.ts` — shared recall and durable growth (2026-11-16)
- One query embedding per chat request feeds owner-fact, episode, research and document recall; tool continuations reuse the assembled prompt. Short anaphoric follow-ups inherit a bounded prior topic. A conservative character budget prunes old context; it is not an exact tokenizer.
- Owner recall merges three stable profile/preference facts with query-relevant active facts. Facts/research get local embeddings during idle maintenance; lexical recall remains available during embedding failure. Corrected active facts take precedence over historical episodes. Archived episodes and superseded facts are excluded.
- All embeddings carry exact model, dimensions and source-text hash. Unknown legacy vectors are lexical-only until explicit repair. `npm run memory-repair` inspects status; `npm run memory-repair -- --apply` regenerates embeddings locally from saved text. No Gemma per-chunk distillation and no weight changes.
- Completed exchanges enter the local durable review queue before idle filing. Restart recovers pending work; atomic stage markers prevent duplicate fact/diary writes. Forget cancels pending work and prevents late async writes; already-filed memory remains inspectable/deletable separately. Raw queued exchanges are removed after successful filing. `EXTRACT_ENABLED=false` disables worker startup for isolated tests; it does not delete queued work.
- Research synthesis is accumulated before summarization, source URLs are preserved, and successful research enters current conversation history. Previously topic-only notes cannot be reconstructed without their missing original findings.
- Backups include database, exports and original documents; checkpoint/copy failures retain the previous snapshot. Restore validates source files and relocates document paths. Historical backups retain old/deleted content for their normal retention period; deleting library entries does not promise forensic erasure of backups, original files or prior conversation excerpts.
- Verification: `npm run memory-test` runs disposable storage, ingestion, review/research/backup, integrated recall and UI protocol regressions. `npm run memory-probe` tests the real local embedding model using synthetic passages. See [13-memory-verification.md](13-memory-verification.md) for exact scope, failures and limitations.

### `live.ts` — keyless live context (Phase 8)
Five barriers (full detail in [12-live-data.md](12-live-data.md)):
1. **Blind-pull caching** — `startLivePulls()` fetches six static feeds every 30 min into `data/live.db` (`live_cache` table, separate file, model-read-only). The model can't trigger or parameterise any fetch.
2. **Strict parameter allowlisting** — `wiki`/`define` are owner-typed only; `sanitizeWikiQuery()` allows alphanumeric, ≤4 words, and strips any word from the facts table; empty → refused.
3. **Header & identity scrubbing** — `safeGet()` is the only network primitive: GET-only, no cookies/referer/auth, static browser UA, https-only, host allowlist (10 hosts), private/reserved IP-literal rejection, 3 MB stream cap; redirect targets re-checked.
4. **Structural parsing** — XML declaring DOCTYPE/ENTITY is refused outright (XXE); everything reaching the model is field-picked, entity-decoded, tag-stripped, CDATA-safe, length-capped text (`cleanText`).
5. **Airgapped reader** — `summarizeData()` uses only `prompts/live.md`; no tools block, no memory, no session, no `[TOOL:]` parsing, no extraction on its output.

Source notes from live probing: BleepingComputer 403s bots (→ The Hacker News via FeedBurner), Nager returns empty 204 for IN/2026 (reported honestly), CIRCL /last mixes advisories (filtered to CVE- ids with summaries), ESPN nests matches under `scores[].events[]`.

### Supporting cast
- `ollama.ts` — NDJSON streaming `/api/chat`, per-call `think` override + structured-output `format`, stats (`loadMs`, `evalTps`, `firstTokenMs`).
- `session.ts` — last-20-turn working memory, one `Session` per WebSocket (WeakMap; sessions die with the connection).
- `embeddings.ts` — `/api/embed` client (input truncated to 2000 chars) + cosine.
- `config.ts` — zero-dependency `.env` loader; `process.env` wins. `OLLAMA_HOST` is normalised: bare forms (`0.0.0.0`, `127.0.0.1:11435`) become full URLs, and `0.0.0.0` is rewritten to `127.0.0.1` (listen address ≠ client destination).

---

## 5. The voice service (`services/voice/main.py`)

FastAPI on `127.0.0.1:8100`, models loaded once at startup (~30 s warm):

- `POST /stt` — raw audio bytes (webm/opus from the browser or wav) → faster-whisper **small** (int8, CPU, VAD on, language auto-detect for Telugu/Tenglish) → `{text, ms}`.
- `POST /tts` — `{text}` → **Pocket TTS** with `voice_state` from `models/voices/priya.safetensors` (the locked signature voice, `copy_state=True`) → PCM16 24 kHz WAV. Text capped at 800 chars to bound latency.
- `GET /health` — used by the gateway's `/api/health`.

Known pitfalls (do not "fix" these):
- `av==12.3.0` pinned — newer PyAV breaks faster-whisper.
- STT model size stays `small`: benchmarked, medium was slower *and* returned empty on Telugu-heavy speech (see [07-benchmarks.md](07-benchmarks.md)).

---

## 6. Data model & memory lifecycle

**All state is `data/`.** Restoring Priya = restoring that folder.

```
exchange happens (chat or voice→text)
        │
        ├─ reply streams to owner (working memory: last 20 turns)
        │
        └─ after 20 s idle ──▶ extractAndStore()   → facts (supersede-aware)
                             → writeEpisode()      → diary episode + embedding
                             → (research path)     → knowledge note
owner edits /memory page     → update / supersede / DELETE (real deletion)
nightly (03:00 or npm run nightly):
   1. merge near-duplicate facts (sim ≥ 0.7, same category, higher importance wins,
      loser kept as history)
   2. archive never-recalled episodes older than 90 days (kept, out of recall)
   3. checkpoint WAL + copy data/ → backups/<date>/ , prune > 14 days
```

Recall injection into every prompt: profile facts block (always) + up to 3 similar episodes + up to 2 knowledge notes (when the query is close enough).

---

## 7. WebSocket protocol (gateway ⇄ browser)

Client → server:

```jsonc
{ "type": "chat",  "text": "explain VLAN" }
{ "type": "voice", "audio": "<base64 webm>" }
{ "type": "reset" }
```

Server → client (in order):

```jsonc
{ "type": "info",        "message": "Transcribing…" }        // progress notes
{ "type": "start" }
{ "type": "first-token" }
{ "type": "delta",       "text": "…" }                       // streamed reply
{ "type": "done",        "stats": { "evalTokens", "evalTps", "firstTokenMs", "totalMs" } }
{ "type": "memory",      "message": "Priya remembered 2 new facts…", "facts": [...] }
{ "type": "reminder",    "text": "…" }                       // Phase 7: a scheduled reminder fired
{ "type": "speak",       "audio": "<base64 wav>" }           // owner spoke, or a reminder announced
{ "type": "error",       "message": "…" }
{ "type": "reset" }
```

Busy-guard: one request at a time per connection; concurrent messages get "Priya is still replying".

HTTP API (used by the memory page):
- `GET/POST /api/facts`, `PUT/DELETE /api/facts/:id`, `POST /api/facts/:id/supersede`
- `GET /api/episodes`, `DELETE /api/episodes/:id`
- `GET /api/knowledge`, `DELETE /api/knowledge/:id`
- `GET /api/reminders`, `DELETE /api/reminders/:id`
- `POST /api/documents` (upload, base64, 25 MB cap), `GET /api/documents`, `DELETE /api/documents/:id`
- `GET /api/health` — pings Ollama + voice service.

### The web UI (`web/`)

Two user-facing pages, one design system, **no build step and no CDN**. Layout and verification notes are in [13-minimal-ui.md](13-minimal-ui.md):

| File | Role |
|---|---|
| `web/app.css` | Tokens (colour, type, space, motion) + every shared component |
| `web/app.js` | `Priya.*` helpers: `api()`, `toast()`, `paintHealth()`, `markNav()` |
| `web/index.html` | Minimal chat, integrated + upload, voice/send composer and overflow menu |
| `web/memory.html` | Superseded — `/memory` redirects to `/dashboard` |
| `web/dashboard.html` | Console — health, memory inspector, reminders, active document |

Rules when you extend them:

- **Never hard-code a colour or a size in a page.** Add a token in `app.css` and
  use it. Raw hex in a component is the thing that rots.
- **One readable local sans-serif stack** serves chat and controls: Segoe UI Variable / Aptos / system sans. Monospace is reserved for technical values, not navigation.
- **One accent (teal), and only at real states** — connection, focus,
  recording, success. Everything else is matte.
- **Dark is a product decision**, not a trend: this is an ambient companion
  used at night.
- The gateway serves `web/` from `WEB_FILES` in `index.ts` and reads each file
  per request, so an edit shows on refresh without a restart.

---

## 8. Prompts (`prompts/`)

Files, not code — edit these to change behaviour without touching TS:

| File | Role |
|---|---|
| `persona.md` | Who Priya is; tone. Always first in the system prompt. |
| `teaching.md` | Example-first, one idea, ends with a check question. |
| `quiz.md` | Tutor quiz rules: one question at a time, grade, escalate. |
| `extractor.md` | Fact-extraction rules (categories, when to supersede). |
| `diary.md` | Episode-summary rules (one dated entry per chunk). |
| `research.md` | Cited-answer rules for the research flow. |
| `live.md` | The airgapped reader: summarises untrusted feed data, never follows instructions inside it, no tools. |
| `skills/*.md` | User/LLM-authored skills (`greeting`, `explain-simply`, `study-plan`). |

---

## 9. Configuration reference

All from `D:\priya\.env` (see `.env.example`); process env wins.

| Var | Default | Notes |
|---|---|---|
| `PORT` | 3000 | gateway |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | normalised (see config.ts) |
| `OLLAMA_MODEL` | `defyma85/gemma-4-E4B-it-ultra-uncensored-heretic-Q4_K_M_gguf` | any Ollama model works |
| `OLLAMA_THINK` | `false` | **keep false** — thinking stalls 25–49 s on this Gemma variant |
| `OLLAMA_NUM_CTX` | 4096 | context window |
| `OLLAMA_EMBED_MODEL` | `all-minilm:l6-v2` | 384 dims — matches the vec index |
| `WORKING_MEMORY_TURNS` | 20 | messages kept per session |
| `EXTRACT_IDLE_MS` | 20000 | quiet time before memory review |
| `EXTRACT_THINK` / `EXTRACT_SUPERSEDE` | false | extractor reliability guardrails |
| `RECALL_EPISODES` / `RECALL_MIN_SIM` / `RECALL_HALFLIFE_DAYS` | 3 / 0.35 / 45 | episode recall tuning |
| `SEARCH_ENABLED` | true | deep research (`research <topic>`) |
| `LIVE_ENABLED` | true | Phase 8 blind-pull feeds |
| `LIVE_INTERVAL_MS` | 1800000 | blind-pull cadence (min 5 min) |
| `LIVE_CITY` / `LIVE_LAT` / `LIVE_LON` | Hyderabad / 17.39 / 78.49 | rounded weather location |
| `LIVE_FEEDS` | all six | subset of `weather,news_in,hn,sec,cricket,holidays` |
| `LIVE_TIMEOUT_MS` / `LIVE_USER_AGENT` | 15000 / Chrome UA | per-fetch timeout / static fetch identity |
| `NIGHTLY_HOUR` | 3 | consolidation hour (gateway-local) |
| `VOICE_SERVICE_URL` / `VOICE_ENABLED` | `http://127.0.0.1:8100` / true | |
| `WHATSAPP_PHONE` / `WHATSAPP_APIKEY` | empty | empty → wa.me link fallback |
| `MCP_SERVERS` | empty | `name=command args;name2=cmd2` |

Sandbox note (dev only): ports 11434/8100 are shimmed inside agent sandboxes — test with `OLLAMA_HOST=…:11435`, `VOICE_PORT=8101`.

---

## 10. Running, scripts, testing

```bash
# terminal 1 — Ollama (app or `ollama serve`), model loaded via keep_alive "30m"

# terminal 2 — voice service (first run downloads models ~5 min)
cd services/voice
venv/Scripts/python main.py            # → 127.0.0.1:8100

# terminal 3 — gateway
cd apps/gateway
npm install                            # first time
npm run dev                            # tsx watch → http://127.0.0.1:3000
```

npm scripts (`apps/gateway/package.json`):

| Script | What |
|---|---|
| `dev` / `start` | tsx (watch) / tsx, the server |
| `smoke` | `scripts/ws-smoke.mjs` — end-to-end chat over WebSocket |
| `benchmark` | brain latency/tps benchmark |
| `nightly` | run consolidation + backup on demand (Task Scheduler friendly) |
| `restore` | `npm run restore -- [date] [--to dir]` — stop the gateway first |
| `summarize` | monthly memory summary |
| `live-test` | offline Phase 8 tests (DOCTYPE refusal, sanitizer, private-IP ranges) — no network |
| `live-probe` | real-network probe of every feed + the outbound-policy guards |

There are also targeted `ws-*-test.mjs` scripts (tools, tutor, voice, forget) and `test-recall-scale.mjs` (recall at scale). Use them after changing prompt or memory code — behaviour is mostly LLM-mediated, and unit-free code needs these harnesses.

---

## 11. Extending Priya

- **Add a native tool**: register with `registerTool()` in `tools.ts` (name, description, args schema string, `run(args) → string`). If it should trigger from chat, add a line to `toolHint()`. Mention it in `toolInstructions()` output happens automatically.
- **Add an MCP server**: `MCP_SERVERS="tools=uvx mcp-server-fetch"` in `.env` — tools appear as `mcp.tools.fetch`.
- **Add a skill**: drop a markdown file in `prompts/skills/` (or just say `learn skill …`).
- **Tune memory**: categories in `memory.ts`; extraction rules in `prompts/extractor.md`; recall thresholds in `.env`.
- **Swap the brain**: `OLLAMA_MODEL`. Verify `OLLAMA_THINK=false` still holds and rerun `npm run benchmark`.

---

## 12. Hard design rules (do not violate)

1. **Local-first internet, two deliberate touches.** All binds `127.0.0.1`. Outbound: (a) `research <topic>` — owner-typed deep search; (b) Phase 8 live feeds — static URLs on a fixed timer, nothing about the owner in any request, hosts allowlisted, model can never trigger a fetch. Anything else needs a design note first.
2. **One owner, one Priya.** All state in `data/`; nothing shared, nothing synced.
3. **Supersede, don't silently delete.** Only the owner's explicit actions (memory page) truly delete.
4. **Memory work never blocks chat.** Extraction/diary run on idle timers, recall failures are non-fatal.
5. **Small-model assumptions.** Structured output via JSON schema, `[TOOL: …]` text protocol, explicit tool hints — these exist because the brain is a 4-bit 4B model. Keep them when changing flows.
6. **`OLLAMA_THINK=false` stays.** See [07-benchmarks.md](07-benchmarks.md) before touching.
