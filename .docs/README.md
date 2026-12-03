# Priya — Project Memory

Source of truth for the Priya build plan. Priya is a private, local-first personal AI companion that lives on the owner's own laptop: voice in and out, and a memory system that grows with the owner over time.

**Status:** built and running locally — P0–P8 plus the local Windows agent,
multi-step orchestration, LFM3 vision and optional cloud escalation (2026-12-04).

## Docs

| File | Contents |
|------|----------|
| [01-overview.md](01-overview.md) | Core idea, growth timeline, memory scope (what she remembers — and deliberately doesn't) |
| [02-memory-engine.md](02-memory-engine.md) | The heart of the project: three memory layers, extraction pipeline, scoring & forgetting rules |
| [03-architecture.md](03-architecture.md) | Text-first flow, Node + Ollama stack, service contract, system structure, data folder |
| [04-models.md](04-models.md) | Locked picks: Gemma 4 E4B via Ollama, all-minilm embeddings, Pocket TTS voice, Tenglish items |
| [05-roadmap.md](05-roadmap.md) | Six phases — text-first backend (1–4), voice layer (5), polish (6) — with "done when" criteria |
| [06-principles.md](06-principles.md) | Non-negotiable privacy rules and the build-order priority |
| [07-benchmarks.md](07-benchmarks.md) | Measured brain performance (Gemma/qwen3) + the thinking-trap finding |
| [08-research-notes.md](08-research-notes.md) | Evaluated & rejected options (harness², voice models) + ideas worth stealing |
| [09-v2v-plan.md](09-v2v-plan.md) | Voice-to-voice framework plan — hands-free, sentence-streamed TTS, true barge-in |
| [10-milestone-check.md](10-milestone-check.md) | Project Aim verified clause-by-clause with live evidence (report-ready) |
| [11-developer-guide.md](11-developer-guide.md) | Developer doc: what was built, module walkthrough, protocols, config, extension guide |
| [12-live-data.md](12-live-data.md) | Phase 8: keyless blind-pull live feeds + sanitized lookups, five anti-injection barriers as implemented |
| [13-minimal-ui.md](13-minimal-ui.md) | Chat-first composer, compact dashboard memory, responsive layout and verification limits |
| [13-memory-verification.md](13-memory-verification.md) | Global hybrid memory upgrade: regression results, real restart/deletion checks, embedding repair and OCR limitations |
| [14-ocr-comparison.md](14-ocr-comparison.md) | MiniCPM-v4.6:1b versus Moondream: fixture results, selected default and full ingestion verification |
| [15-rich-chat.md](15-rich-chat.md) | Local Markdown/code/diagram/chart rendering, copying/downloads and server-scored selectable quizzes |
| [16-messaging.md](16-messaging.md) | Gmail OAuth/tools and Baileys self-chat/media: setup, approvals, bounded downloads, tests and privacy limits |
| [17-windows-daemon.md](17-windows-daemon.md) | PM2 setup, login persistence, log retention and approval boundaries |
| [18-local-windows-agent.md](18-local-windows-agent.md) | Local files/PowerShell/computer-use tools, orchestration, strategies, trajectories and approvals |
| [19-lfm3-vision.md](19-lfm3-vision.md) | LFM3-VL-2B chosen as the vision model on measured evidence, the 0–1000 coordinate finding, and why Omni is deferred |
| [20-gui-execution-reliability.md](20-gui-execution-reliability.md) | Runtime-enforced GUI execution: grounding provenance, state machine, approval policy, window/document safety and evidence-required completion |

## Hard constraints (read first)

- **100% local:** all services bind to `127.0.0.1`, no cloud, no telemetry, no API keys.
- **One owner, one Priya.** Memory persists on the owner's disk, in one `data/` folder.
- **Text-first (owner decision, 2026-11-12):** Phases 1–4 ship a usable text Priya on Node + Ollama; the voice layer (locked stack) arrives in Phase 5.
- **Brain:** the owner's existing Ollama **Gemma 4 E4B-it** — no model downloads needed to start; Ollama's cloud features are disabled on this machine.
- **If time runs short,** cut the episodic diary before the extractor: extraction + profile memory **is the product**; everything else is polish.
