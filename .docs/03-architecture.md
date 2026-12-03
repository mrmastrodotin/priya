# 03 · Architecture

**Text-first build (owner decision, 2026-11-12):** the backend runs on **Node.js + Ollama only** — no Python services until the voice phase. Node runs the house; Ollama runs the brain.

## Conversation flow (text backend — current build target)

1. Owner types in the local chat page → Node gateway.
2. Gateway recalls memory (working memory + profile facts) and builds the compact prompt: persona + recalled memory + recent chat + the owner's message.
3. Gateway streams the reply from Ollama (`POST /api/chat`, `stream: true`) token-by-token to the page.
4. After replying, the **growth loop** runs: an extraction pass over the exchange — score, dedupe, write to memory (Phases 3–4).

The "under two seconds" target applies to the voice phase; for text, the metrics are first-token latency (streamed) and warm-model tok/s.

## Stack

### Node.js 20+ · TypeScript — Gateway & App
Everything the owner touches, and everything that must never block.

- **Web UI** — text chat page now; voice controls join in the voice phase (served locally)
- **HTTP + WebSocket server** (`ws`) — streams tokens to the page (later: audio)
- **Session manager** — working memory: last ~20 turns, in-process
- **Memory API** — profile & episode CRUD over SQLite (Node's built-in `node:sqlite` — zero native dependencies)
- **Orchestrator** — recall → LLM stream → extraction, handles timeouts
- **Scheduler** — nightly consolidation job, backups, memory export

### Ollama — the brain (already installed on the owner machine)
- **LLM** — Gemma 4 E4B-it (owner's existing pull; see 04-models.md)
- **Embeddings** — `all-minilm:l6-v2` (384-dim, already installed) replaces the planned Python MiniLM service
- **Extraction** — Ollama's JSON/structured-output mode, called directly from Node — no separate extractor service needed for the text phase

### Python AI services — deferred to the voice phase
- **STT service** — faster-whisper behind `/stt`
- **TTS service** — Pocket TTS `serve` behind `/tts` with the fixed `priya.safetensors` voice
- **VAD + barge-in** — Silero VAD in the loop

## Service contract

| Call | Direction | Payload | Phase |
|------|-----------|---------|-------|
| `POST /api/chat` | Node → Ollama | messages → streamed tokens | 1 (text) |
| extraction call | Node → Ollama | transcript → JSON candidate facts (structured output) | 3 (extraction) |
| `POST /api/embed` | Node → Ollama | text → 384-dim vector (`all-minilm:l6-v2`) | 4 (diary) |
| `POST /stt` | Node → Python | audio/wav → `{ text, ms }` | 5 (voice) |
| `POST /tts` | Node → Python (Pocket TTS) | sentence → audio chunk | 5 (voice) |

Ollama base URL comes from `OLLAMA_HOST` (default `127.0.0.1:11434`) — see the port note in 04-models.md.

## System structure — four boxes, one data folder

1. **Interface** — text chat page (now), voice page (Phase 5). Simple local pages; nothing fancier than needed.
2. **Gateway (Node.js) — the coordinator.** Holds the conversation, calls Ollama, reads/writes memory, runs the nightly housekeeping job.
3. **Ollama — brain + embeddings** (now); **Python AI services — ears, voice** (voice phase).
4. **The data folder — all of Priya in one place:** profile memory (typed facts table), episodic diary (dated summaries + embeddings), settings & persona, nightly backups. Restoring Priya = restoring one folder.

### How the boxes talk

- Small local requests only, per the contract above; everything on `127.0.0.1`.
- Plain request/response shapes agreed up front, so gateway, pages and Ollama calls can be built and tested separately.
