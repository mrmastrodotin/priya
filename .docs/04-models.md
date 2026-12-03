# 04 · Local Models

> **Owner machine (verified 2026-11-12):** 23.3 GB RAM · Ryzen 7 6800H (8C/16T) · RTX 3050 4 GB · Node 24 · Python 3.12 · Ollama 0.32.14 (cloud disabled).

## Core picks

| Job | Model | Format / size | Status |
|-----|-------|---------------|--------|
| Brain · LLM | **Gemma 4 E4B-it** — owner's existing Ollama model (`defyma85/gemma-4-E4B-it-ultra-uncensored-heretic-Q4_K_M_gguf`) | Ollama · Q4_K_M · 5.3 GB · 7.5B raw params · 128k context | **Locked 2026-11-12** — smoke-tested: ~16 tok/s generation, ~15 s one-time load (partial RTX 3050 offload) |
| Ears · STT | **faster-whisper** (size from benchmark) | small ~460 MB / medium ~1.5 GB | Voice phase (Phase 5) |
| Voice · TTS | **Kyutai Pocket TTS** + fixed `priya.safetensors` | ~100M params, CPU-only, ~200 ms to first chunk | **Locked** — see voice section |
| VAD | **Silero VAD** | ~2 MB, MIT | Voice phase — enables barge-in |
| Embeddings | **`all-minilm:l6-v2` via Ollama** | 384-dim, ~100 MB, already installed | **Locked** — replaces the planned Python MiniLM service |

## Brain notes

- The Gemma pull is an "uncensored-heretic" community variant (owner's choice, already on disk). **Validate instruction-following and JSON reliability during the text/extraction phases**; if extraction quality disappoints, `qwen3:1.7b` (1.4 GB, installed) is the fast fallback, and a clean Qwen2.5-3B GGUF via llama.cpp remains the alternative.
- Context: 128k supported, but keep `num_ctx` at 4k–8k for latency (Ollama defaulted to 4096 on the 4 GB GPU).
- Set `keep_alive` ≥ 30 m in the gateway so the ~15 s model load happens once per session, not per message.
- Measured 2026-11-12: 4 eval tokens in 0.24 s (~16 tok/s) after load. Good enough for text streaming; re-benchmark in Phase 0 with realistic prompts.

## Ollama setup notes

- Models dir: `C:\Users\Mastro\.ollama\models`; cloud disabled (`OLLAMA_NO_CLOUD=true`) — fits the local-only principle.
- Installed models: gemma-4-E4B-it (5.3 GB), qwen3:1.7b (1.4 GB), ornith-1.5:9b (6.6 GB), LFM2-1.2B (0.7 GB), all-minilm:l6-v2 ×2, vectorcore-qwen-tools (1.7 GB).
- **Port note:** in the agent sandbox, `127.0.0.1:11434` is intercepted by a non-Ollama service (a real Ollama binds fine on other ports — verified on 11435). The gateway must read `OLLAMA_HOST` from config/env; the owner's default stays `127.0.0.1:11434`.

## Priya's voice — locked

- Engine: `pip install pocket-tts` (CC-BY-4.0 weights); its FastAPI `serve` mode becomes `/tts` in the voice phase.
- **Signature voice: `priya.safetensors`** — built-in **alba** state (male, warm tone); owner: *"fix with this voice only."* One fixed, deterministic voice state that ships with Priya. File at `scratch/voice-test/voices/priya.safetensors` (6.2 MB); moves into `models/voices/` in Phase 0.
- Alternatives if revisited: **Kokoro-82M** (best tone, batch-synth per sentence, Apache — measured 2.2–3.7 s for 8–9 s audio on this machine), **Piper** (lightest), or clone any 5 s reference (requires one-time HF login to gated `kyutai/pocket-tts`).

## Tenglish (Telugu + English) — voice-phase items

Owner's language profile (2026-11-12): **Indian English focus, Telugu–English code-mixing**.

- **Accent:** the locked voice covers Indian-flavoured English; a stronger accent is possible later by cloning an Indian reference (one-time HF login).
- **Telugu words spoken correctly:** Pocket TTS has no Telugu phonology — Phase 5 benchmark: **AI4Bharat Bulbul v2** / **IndicF5** (Telugu + code-mixed English, CC-BY) as a second TTS for Telugu-heavy sentences.
- **Telugu STT:** whisper `small` is weak on Telugu — benchmark `small` vs `medium` with real Tenglish audio in Phase 5.
- **Slang / Tenglish phrasing:** persona prompt (LLM side), not the TTS.

## RAM-based recommendation

| RAM | Configuration | Notes |
|-----|---------------|-------|
| 8 GB | 1.5–1.7B brain + whisper base + Pocket TTS | Lean; 4k context. |
| 16 GB | 3B-class brain + whisper small + Pocket TTS | Original sweet spot. |
| 32 GB | 7B-class brain + whisper medium | Keep a small model as battery fallback. |
| **This machine (23.3 GB)** | **Gemma 4 E4B (5.3 GB) + whisper small/medium + Pocket TTS** | Headroom for embeddings, SQLite, browser. |

**Rule:** start with the locked picks, measure in Phase 0, and step down only if latency — not taste — demands it. Everything here is offline and free; no API keys. Ollama's cloud features are disabled on this machine.
