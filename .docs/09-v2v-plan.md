# 09 · Voice-to-voice framework — plan (owner request, 2026-11-15)

Goal: real human-level talking experience — hands-free, instant responses, interruptible mid-sentence — on Priya's existing local stack. NOT end-to-end S2S models (Moshi/Qwen-Omni rejected: too heavy, no memory/tools integration).

## Current vs target latency anatomy

Current (turn-based): utterance end → [click] → whisper (2–5 s) → FULL Gemma reply (5–30 s) → full TTS (1–3 s) → speech starts. Total 8–35 s silence, no interruption.

Target: she starts speaking ≤ 4 s after you stop, and you can cut her off mid-word.

## V2V-1 — Hands-free turn-taking + sentence-streamed TTS
- Browser: continuous mic capture (AudioWorklet PCM, 16 kHz mono, echoCancellation + noiseSuppression constraints) + Silero VAD via onnxruntime-web (WASM, ~2 MB). VAD decides speech start (auto-open an utterance) and end (700 ms silence = done → auto-send). Mic button becomes mute/unmute.
- Gateway: on utterance end → whisper final pass → normal chat flow, BUT the LLM stream is split at sentence boundaries → each sentence POSTs to `/tts` (0.67 s per short sentence) → `speak` events fire as sentences complete → page queues and plays them while the rest generates.
- Latency budget: whisper final 1–2 s + first sentence ≈ 1 s TTS + start ≈ 4 s max.

## V2V-2 — True barge-in + streaming STT partials
- While she speaks: VAD keeps monitoring the mic (echo-cancelled). Speech detected → abort LLM generation (AbortController) + stop playback queue → your speech becomes the new utterance.
- STT partials: re-run whisper on the growing buffer every ~1 s while the owner talks (throttled; final pass at utterance end). CPU contention with Gemma generation is the known risk — mitigations: whisper `base` fallback during concurrent generation, or RTX 3050 acceleration for TTS (Pocket TTS ~2.6× on GPU).
- Volume ducking while owner speaks.

## V2V-3 — Naturalness (later)
- Semantic turn-taking: don't cut the owner mid-clause on a pause (LLM completeness check on silence).
- Backchannels ("hmm", "right"), sentence-rhythm variation.
- Bulbul v2 / IndicF5 for spoken Telugu words (Tenglish TTS).
- Streaming-first ASR evaluation (Kyutai STT / Moonshine) if whisper partials cost too much CPU.

## Constraints & risks
- Echo: headphones recommended; speaker users rely on browser AEC.
- CPU contention: the 6800H runs whisper + Gemma + TTS concurrently only if each piece is small — sentence-sized everything.
- Keep: memory/tools/skills/quiz all work by voice unchanged — V2V is a transport upgrade, not a brain change.
