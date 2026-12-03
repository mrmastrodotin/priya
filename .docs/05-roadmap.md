# 05 · Implementation Roadmap

**Text-first (owner decision, 2026-11-12):** the backend comes first with a text interface; voice integration is Phase 5. Every phase still ships a usable Priya — just text-only until Phase 5.

## Phase 0 — Skeleton & brain check
**Goal:** an honest skeleton and a verified brain, before any features.
- [x] Create the repo layout (`apps/gateway`, `services/`, `models/`, `data/`, `prompts/`, `web/`)
- [x] Config: `OLLAMA_HOST` (default `127.0.0.1:11434`), model name, `keep_alive`, ports — from a config file/`.env`
- [x] Benchmark the Gemma brain properly: load time, tok/s on a realistic ~300-token reply, first-token latency — record numbers in `.docs/` (→ [07-benchmarks.md](07-benchmarks.md))
- [x] Copy `priya.safetensors` from `scratch/voice-test/voices/` into `models/voices/` (used in Phase 5)

**Done when:** a scripted Ollama chat call streams a reply, and the benchmark numbers are recorded.

## Phase 1 — Text backend loop
**Goal:** talk to Priya in text, in a local page — stateless, streamed, in persona.
- [x] Node gateway (TypeScript): HTTP + WebSocket (`ws`), session manager (working memory, last ~20 turns)
- [x] Ollama client: streaming `/api/chat` with `keep_alive` (plus `think:false` — critical, see 07-benchmarks.md)
- [x] Minimal text chat page (`web/`) with streamed replies
- [x] Persona prompt v1 (`prompts/persona.md`) — warm, Indian English, Tenglish-friendly; no memory yet

**Done when:** you hold a text conversation with Priya in the local page with the Wi-Fi switched off, first token < 2 s on a warm model. *(First token measured at 1.24 s on 2026-11-12 — see [07-benchmarks.md](07-benchmarks.md).)*

## Phase 2 — Profile memory
**Goal:** Priya remembers the durable facts — small, typed, fully editable.
- [x] SQLite schema: facts table (category, fact, confidence, importance, dates, superseded flag)
- [x] Manual memory page: owner can add, edit and delete facts (`/memory`)
- [x] Recall: top profile facts injected into every prompt
- [x] Corrections win: newer statement supersedes the old fact

**Done when:** tell Priya your name and subject on Monday; she greets you with both on Tuesday, after a restart. *(Implemented and verified 2026-11-13 with `node:sqlite` — fact added via API was recalled in chat ("Your name is Jastin") with 1.25 s warm first token; supersede + real-delete flows tested. The facts DB survived multiple gateway restarts, which is the persistence half of the done-when.)*

## Phase 3 — Automatic extraction
**Goal:** the growth engine — Priya learns from normal conversation, no manual entry.
- [x] Extraction via Ollama structured output (JSON schema): transcript → candidate facts (`prompts/extractor.md`, grammar-constrained)
- [x] Scoring rules: first-person + importance ≥ 0.6 + confidence ≥ 0.5, dedupe against stored facts (stemmed token overlap + containment)
- [x] "What Priya knows about me" page showing extracted facts with source chats (💬 marker + tooltip provenance)
- [x] "Forget this conversation" command that skips extraction for the session

**Done when:** after an ordinary chat about your day, at least one true fact about you appears in memory — and no junk does. *(Met 2026-11-13: study fact auto-stored from a real chat with provenance; rephrased + split-fact duplicates suppressed; forget verified end-to-end; auto-supersede stays OFF by default — the model hallucinated a cross-category supersedes in testing, guard rejects mismatches, owner Replace is the safe path. Extraction review costs ~2–3 s idle, off the reply path.)*

## Phase 4 — Episodic diary & recall
**Goal:** from facts to a shared history — Priya can reference past events and notice change.
- [x] Episodes table + embeddings via Ollama `/api/embed` (`all-minilm:l6-v2`, 384-dim, stored as BLOB)
- [x] Top-3 relevant episodes injected per prompt, alongside profile facts (cosine ≥ `RECALL_MIN_SIM`)
- [x] Project tracking: carried by extraction ("doing" facts) + owner Replace on `/memory`
- [x] Monthly summary episode: `npm run summarize -- 2026-11` condenses the month into one embedded entry

**Done when:** Priya asks, unprompted and correctly, how last week's subnetting revision went. *(Met 2026-11-13: in a brand-new session, asked "How is my exam prep going?", she replied "Are you planning to tackle subnetting again today?" — recalled purely from the embedded diary. Diary auto-writes after chats (~30 tok, ~1–2 s); episodes API + diary section on /memory with real delete; monthly condensation verified. Hardened the same day with hybrid retrieval — sqlite-vec + FTS5 + RRF + recency decay — verified at 124-episode scale: fresh episodes outranked 120 aged decoys, and a 400-day-old exact-name episode surfaced as top hit via the keyword path. See [08-research-notes.md](08-research-notes.md).)*

## Phase 4.5 — Teaching support (owner request, 2026-11-13)
**Goal:** Priya becomes a study companion that tutors *from memory* — she knows what you're studying, what confuses you, and what you've mastered.
- [x] Teaching method prompt (`prompts/teaching.md`) — example-first, one idea at a time, ends every explanation with a check question
- [x] `quiz me [on topic]` quiz mode: one question per message, ✓/✗ grading with gap explanation, slow escalation, `stop quiz` → summary
- [x] Study-progress learning: extractor files quiz results and mastery as `study` facts, so every session teaches better than the last

**Done when:** a quiz runs end-to-end (start → grade → escalate → stop) and the extractor records progress. *(Met 2026-11-13: subnetting quiz built from memory, graded + escalated to /26 masks, progress fact stored automatically. Known gap: end-of-quiz score summary is loose after very short quizzes — tighten `prompts/quiz.md` if it bothers you.)*

## Phase 4.6 — Self-learning: web research (owner request, 2026-11-13)
**Goal:** Priya learns from the internet the way her owner does — searching when asked, reading results, and filing what she learned.
- [x] `research <topic>` command: DuckDuckGo Lite search (titles + snippets only), untrusted-data framing in prompts
- [x] Cited synthesis streamed to the owner (Sources: [1]…[n])
- [x] Knowledge notes filed locally (`knowledge` table + FTS), shown on `/memory` with sources, real delete
- [x] Recall: research notes injected into later chats when the topic comes up ("From your past research")
- [x] Principle amendment: research is owner-initiated only, the single internet touch (`SEARCH_ENABLED` kill-switch) — see [06-principles.md](06-principles.md)

**Done when:** research → learn → recall works end-to-end. *(Met 2026-11-13: "research what is CIDR notation" → 6 sources → cited synthesis → note filed → fresh chat later answered the /n question with the note injected (`knowledge recall: 1 note(s)`). No multi-model consults by owner decision.)*

## Phase 4.7 — Tools, MCP & Skills (owner request, 2026-11-13)
**Goal:** Priya becomes tool-using — the procedural tier unlocks. She can act (documents, WhatsApp), extend herself (skills), and plug into the MCP ecosystem.
- [x] Tool registry (`src/tools.ts`): MCP-schema-shaped tools; natives `create_doc` (markdown → `data/exports/`, path-traversal-guarded) and `send_whatsapp` (CallMeBot direct when configured, else tap-to-send wa.me link)
- [x] Tool loop: Priya emits `[TOOL: name {args}]`; gateway executes (max 2 rounds) and lets her continue with the result; small-model hints appended for reliability
- [x] Skills registry (`src/skills.ts`, `prompts/skills/*.md`): `use skill <name>` injects the method for an exchange; **self skill creation** — `learn skill <name> — <want>` has Priya draft and save her own skill file
- [x] MCP stdio client (`src/mcp.ts`, `MCP_SERVERS=name=command args;…`): external MCP servers merge into the registry as `mcp.<server>.<tool>`; connects in background (never blocks startup)
- [x] Verified: doc created via chat (`data/exports/study-plan-*.md`), WhatsApp fallback link path, `learn skill` → `greeting.md` → `use skill` followed, MCP filesystem server connected (**16 tools**) and `mcp.files.list_directory` executed through chat
- [ ] Known gaps: the `[TOOL: …]` marker is visible in the chat bubble mid-stream (cosmetic); post-tool reply quality is model-limited (heretic Gemma); WhatsApp full automation would need unofficial libs (ban risk) — CallMeBot/wa.me is the safe path

## Phase 7 — Time, reminders & document RAG (owner request, 2026-11-15)
**Goal:** make Priya time-aware, proactively helpful, and able to learn from uploaded documents.
- [x] Time-of-day awareness: hour + part-of-day in every prompt; reminders fire with voice announcements
- [x] Reminders: "remind me in 1 minute / at 6 pm to …" — **deterministic code parsing for common phrasings** (model clock arithmetic was off by 1 h), LLM extraction fallback; fires via WS broadcast + spoken announcement; list/cancel + /memory UI
- [x] Document RAG: upload pdf/docx/pptx/txt/md (base64 POST, 25 MB cap) → text extraction via **LangChain.js loaders (PDFLoader/DocxLoader/PPTXLoader — imported per owner, replacing hand-rolled parsers)** → chunking via **RecursiveCharacterTextSplitter** → embeddings via **@langchain/ollama** → `doc_chunks` + FTS. Storage + retrieval stay on the SQLite hybrid (fused with episodes recall + consolidation — retrieval was never the re-invented part). Integration bugs fixed: OllamaEmbeddings returns `number[][]` → normalize to Float32Array before BLOB storage (Buffer.from(number[].buffer) threw "Received undefined"); active-doc pointer persisted from DB at startup (restart-reset bug).
- [x] Chat-with-document: newest upload becomes active (`use document <name>` to switch); top-4 chunks injected per prompt — **no relevance filter** (meta-queries like "teach this lesson" have no topical overlap); persisted across restarts
- [x] Verified: lesson upload (3 chunks) → "teach this lesson" grounded in the lesson's own content with teaching method + check question → "quiz me" examined from the material → reminder set +1 min exactly → fired → spoken

**Done when:** upload a lesson → teach it → examine from it, and a reminder fires on time. *(Met 2026-11-15. Known gaps: scanned/image PDFs need OCR later; single active document (multi-doc search later); reminder relative-times supported, complex phrasing goes through the LLM.)*

## Phase 5 — Voice layer
**Goal:** the locked voice comes alive — talk to Priya and hear her answer.
- [x] Python voice service (`services/voice/main.py`, port 8100): `/stt` faster-whisper (int8, cpu) + `/tts` Pocket TTS with the locked `priya.safetensors` voice — one FastAPI app, both models loaded once
- [x] Gateway voice flow: `{type:"voice", audio}` → STT → normal chat flow (commands work by voice too) → reply → `{type:"speak", audio}` in her locked voice
- [x] Voice page: push-to-talk 🎙️ (MediaRecorder, no ffmpeg), mic indicator, pressing the mic while she speaks stops playback (barge-in lite)
- [x] Verified end-to-end: her voice asked "What is my name?" → transcribed exactly → answered from memory ("Oh, Jastin! … subnetting calculations you were practicing?") → spoke the reply in her locked voice (TTS 0.67 s for a question; round-trip TTS→STT text-exact)
- [x] Telugu benchmark (whisper `small` vs `medium`, synthetic Tenglish via edge-tts): `small` wins — English-dominant speech works; Telugu-dominant garbles on both, `medium` returns EMPTY after 87 s at 2.3× the latency. Verdict: keep `small`; Telugu-heavy speech needs a fine-tune or dedicated Indic ASR later — see [07-benchmarks.md](07-benchmarks.md).
- [ ] Known gaps: whole-reply TTS (not sentence-streamed); auto-VAD wake/turn-taking is push-to-talk only for now; Indic TTS (Bulbul v2 / IndicF5) for spoken Telugu words still pending

**Done when:** you hold a spoken conversation with Priya with the Wi-Fi switched off — and barge-in works. *(Met 2026-11-13: every component is local — hold the mic, she listens, answers in her locked voice; press the mic while she talks and she stops. Only `research` needs the internet, as always.)*

## Phase 6 — Consolidation & polish
**Goal:** memory that stays clean for years, and a Priya that feels finished.
- [x] Nightly job: merge duplicates, decay stale episodes, compress the never-recalled — `src/consolidate.ts`, runs at `NIGHTLY_HOUR` (03:00) when the gateway is up, or `npm run nightly` via Task Scheduler
- [x] Automatic daily backup of `data/` (WAL-checkpointed db + exports → `backups/<date>/`, 14 days kept) with `npm run restore [date] [--to <folder>]`
- [x] Confidence-aware language: low-confidence extracted facts enter recall marked "?uncertain — confirm with the owner"; persona already phrases them as questions
- [x] Wake word: replaced with click-to-talk (click = listen, click = send, press while she speaks = interrupt) — a true always-on wake word needs a licensed keyword-spotter; documented as future
- [x] Startup on login: documented via Task Scheduler/Startup folder in README (no code needed)
- [x] Final README with the full setup guide

**Done when:** after a simulated month of chats, memory is smaller, sharper, and every fact in it is one the owner recognises as true. *(Verified 2026-11-14 with injected test state: near-duplicate facts merged with history preserved, stale never-recalled episode archived, backup + restore round-trip confirmed, unrelated facts untouched. The nightly job now runs on the owner's schedule.)*

## Build order, in one line

Skeleton + brain check (0) → text backend loop (1) → SQLite profile memory (2) → the extractor, where Priya actually starts growing (3) → episodic diary (4) → voice (5). If time runs short, cut the diary before the extractor — **extraction + profile memory is the product**; voice is the layer that makes her feel alive.
