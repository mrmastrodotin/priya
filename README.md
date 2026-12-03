# Priya — a personal AI that grows up with its owner

A private, local-first AI companion with text/voice, long-term memory, tutoring, tools and desktop actions. Model inference and storage run on your laptop without an AI subscription. Optional WhatsApp/Gmail account connections and public research/live feeds still use internet services; desktop actions use a local open-source MCP provider.

Full build plan & decisions: [`.docs/README.md`](.docs/README.md) · current status: **P0–P8 built** (P8 live data verified with real feeds — see [`.docs/12-live-data.md`](.docs/12-live-data.md)).

## Prerequisites

- **Node.js 24** (with `node:sqlite`) and **Python 3.11+**
- **Ollama** with the brain model pulled (default: `gemma-4-E4B-it` — any model works via `OLLAMA_MODEL`)
- A microphone (for voice)

## Quick start

```bash
# 1. Start Ollama (the Ollama app, or `ollama serve`)

# 2. Start the voice service (first run downloads models, ~5 min; then ~30 s)
cd services/voice
venv/Scripts/python main.py        # → voice: ready on 127.0.0.1:8100

# 3. Start the gateway
cd apps/gateway
npm install                        # first time only
npm run build:web                  # local rich-message bundles (after installing or editing ui/)
npm run dev                        # → http://127.0.0.1:3000

# 4. Open http://localhost:3000 — type, or click 🎙️ and talk
```

Her memory lives in **`data/`** — facts, diary, research notes, documents. Restoring Priya = restoring that folder (backups are automatic, see below).

## What you can do

| Say / do | What happens |
|---|---|
| Just chat | She answers in persona, using her long-term memory and diary |
| `explain VLAN` · `explain simply` | Teaching method: example first, one idea, ends with a check question |
| `quiz me on subnetting` | Free-text tutor quiz; `stop quiz` for a summary |
| `Give me a multiple-choice quiz on this lesson` | Inline selectable questions, server-held key and code-counted score; `stop quiz` to finish |
| Request code, a flowchart or a chart from supplied data | Markdown/code formatting, local diagrams/charts, Copy code/reply and Download .md — inside chat |
| `research <topic>` | Web search (the **only** internet touch) → cited answer → knowledge note she recalls later |
| `make a document about …` | `create_doc` tool → saved to `data/exports/` |
| `send a whatsapp message: …` | Fixed-recipient Baileys notification to your self-chat, after explicit pairing |
| `learn skill <name> — <what it should do>` | **Priya writes her own skill** into `prompts/skills/` |
| `use skill <name>` | Runs that skill for the next reply |
| `remind me tomorrow at 6 pm to revise` | Scheduled reminder — announced on time, by voice if the page is open |
| Upload documents with the composer **+** button | MarkItDown + local OCR → passages + embeddings in SQLite; later chats automatically search the whole library |
| `use document <name or #id>` · `use all documents` | Focus on one uploaded file, or return to automatic library recall |
| `weather` · `news` · `tech news` · `security news` · `cricket` · `holidays` | Live public data, blind-pulled every 30 min into a local cache — the model never browses |
| `wiki <topic>` · `define <word>` | Keyless lookup, query sanitized against your private facts, summarized in a tool-free isolated call |
| `forget this conversation` | Nothing from this chat gets filed |
| Console at **/dashboard** | Everything she remembers — inspect/edit/delete facts, diary, research notes, documents, reminders — plus live status (**/memory** redirects here) |

## Rich chat

Rich content renders locally inside replies, without adding tabs or homepage options. See [`.docs/15-rich-chat.md`](.docs/15-rich-chat.md) for supported code, Mermaid/chart formats, selectable quiz behavior and security boundaries. `npm run rich-test` runs isolated renderer/protocol tests; `npm run check:ui` type-checks browser source. Rebuild with `npm run build:web` after editing `apps/gateway/ui/`.

## Gmail and WhatsApp self-chat

Gmail and the unofficial Baileys self-chat bridge are opt-in. For setup, account risks, file limits and approvals, see [`.docs/16-messaging.md`](.docs/16-messaging.md).

- Gmail: put Desktop OAuth `credentials.json` in the project root, then run `npm --prefix apps/gateway run gmail:auth`. Enable `GMAIL_ENABLED=true` after authorization. Search is read-only; sending requires an exact preview approval.
- WhatsApp: configure `MY_WHATSAPP_JID`, pair in your local interactive terminal with `npm --prefix apps/gateway run whatsapp:connect`, then enable `WHATSAPP_BRIDGE_ENABLED=true`. Send documents/images/audio to yourself; bounded extraction is passed to the same local agent.
- Downloads live in `whatsapp_media/` and expire after 24 hours. Say `import this file` to retain a supported file in the permanent knowledge library.
- File sends from allowed local roots require disclosure confirmation and exclude credentials. Own echoes are suppressed. No real account was connected or messages sent by automated tests.
- `npm --prefix apps/gateway run messaging:test` runs mocked Gmail, bridge, media and channel tests.

## Windows background execution

See [`.docs/17-windows-daemon.md`](.docs/17-windows-daemon.md) for PM2 setup, explicit Windows login persistence, log retention, tool flags, and approval boundaries. With a stable `PM2_HOME` set, run `npm --prefix apps/gateway run daemon:start`, `daemon:stop`, or `daemon:logs`. Do not start it alongside an existing live gateway. PM2 restarts failures; it cannot keep a sleeping laptop or unavailable Ollama/voice service online.

Tools are assembled in `apps/gateway/src/tools/index.ts`. See [`.docs/18-local-windows-agent.md`](.docs/18-local-windows-agent.md) for the active local computer-use MCP backend, filesystem/PowerShell tools, screenshot perception, 12-step cap, and resumable 120-second WhatsApp YES/NO approvals. Requested OS flags are enabled in `.env`; your real self JID must still be configured after manual pairing. `/status`, `/health`, `/screen`, `/clear`, and `/restart` are direct owner commands. No startup task or account pairing is performed automatically.

## Maintenance — memory that survives years

- **Nightly consolidation** runs at 03:00 when the gateway is up (near-duplicate facts merged, never-recalled episodes archived after 90 days, daily backup of `data/` into `backups/<date>/`, 14 days kept). Prefer Task Scheduler? Run `npm run nightly` daily instead.
- **Restore:** `npm run restore` (newest) or `npm run restore -- 2026-11-14` — stop the gateway first; add `--to <folder>` to inspect without overwriting.
- Facts can be corrected any time on **/dashboard** — corrections supersede, history is never silently deleted.
- **Memory checks:** `npm run memory-test` uses disposable fixtures; `npm run memory-probe` tests the local embedding model. `npm run memory-repair` inspects legacy embedding status; add `-- --apply` to re-embed saved text locally after taking a safety snapshot.
- **Vision:** `hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M` is the default (needs **Ollama ≥ 0.40.12**; older builds hang on its manifest). It matched MiniCPM on all three OCR fixtures (3/3 exact, 0.0 WER) and was faster, and it is the only tested model that could ground GUI controls — 2/3 within 40 px at ~0.66 s versus 0/3 at ~15 s. It reports a **0–1000 coordinate grid**, not pixels; set `VISION_COORDINATE_SPACE` if you change models. Output still carries unverified-OCR warnings. Gemma remains the chat brain; all-minilm supplies embeddings. See `.docs/19-lfm3-vision.md`.
- **Cloud reasoning (optional, off by default):** say "ask the cloud" to send **one** exchange to a hosted reasoning model. Set `CLOUD_ESCALATION_ENABLED=true`, `CLOUD_ESCALATION_URL`, `CLOUD_ESCALATION_KEY` and `CLOUD_ESCALATION_MODEL`. Only your request text is sent — no memory, documents or screenshots. It never runs automatically and never silently falls back to local. See `.docs/06-principles.md`.
- **Skills:** skills installed with the standard CLI (`npx skills add <repo>`) are read from `.zcode/skills/` and `.agents/skills/` and appear in Priya's skill list as reference. A skill you wrote locally wins over an installed one with the same name.

## Configuration (repository-root `.env`, see `.env.example`)

`OLLAMA_HOST` · `OLLAMA_MODEL` · `OLLAMA_THINK` (keep `false` — see below) · `VOICE_SERVICE_URL` · `SEARCH_ENABLED` · `WHATSAPP_PHONE`/`WHATSAPP_APIKEY` · `MCP_SERVERS` · `RECALL_*` · `NIGHTLY_HOUR` · `LIVE_*` (live feeds — see `.docs/12-live-data.md`)

## Troubleshooting

- **Replies stall 25–50 s**: the Gemma variant "thinks" by default — `OLLAMA_THINK=false` is already set; don't remove it.
- **Voice service 404/500**: `pip install "av==12.3.0"` (newer PyAV breaks faster-whisper).
- **STT weak on Telugu-heavy speech**: expected (benchmarked) — switch `STT_MODEL_SIZE=medium` to test, but the benchmark says small wins on CPU.
- **Agent sandbox note (dev only):** local ports 11434/8100 are shimmed inside agent sandboxes — test with `OLLAMA_HOST=…:11435`, `VOICE_PORT=8101`.
