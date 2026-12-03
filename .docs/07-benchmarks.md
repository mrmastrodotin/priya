# 07 · Benchmarks (owner machine)

## Voice (Phase 5, recorded 2026-11-13)

| Metric | Value |
|---|---|
| TTS (Pocket TTS + `priya.safetensors`) | **0.67 s** synth for a 1.4 s question; whole ~190-char reply ≈ 6 s audio, filed and played |
| STT (faster-whisper small, int8, CPU) | **4.85 s** first call incl. warmup; transcribed her own voice text-exact |
| Voice service boot | ~210 s first ever (model downloads); ~30 s warm restart (whisper + english weights cached) |

**Telugu/Tenglish STT (whisper `small` vs `medium`, synthetic Tenglish via edge-tts en-IN voice):**

| Sample | small (3.7 s) | medium (8.6 s, 2.3× slower) |
|---|---|---|
| English-dominant | English perfect, Telugu words phonetic ("Kochem Kashtam Je Undi") | Same quality class ("coachem kashtam je undhi"), still misses "naa peru Jastin" |
| Telugu-dominant | detects `te`, phonetic garble | detects `te`, **87 s processing, returns EMPTY** |

**Verdict: `medium` loses on both speed and Telugu quality (CPU int8). Keep `small`** — it matches the owner's stated focus (Indian English). For Telugu-heavy speech the fix is not a bigger whisper: options are a Telugu fine-tune, or routing detected-`te` audio to a dedicated Indic ASR later. Switching remains one line: `STT_MODEL_SIZE=medium`.

**Pinned dependency:** `av==12.3.0` — newer PyAV breaks faster-whisper's `metadata_errors` kwarg.


Recorded 2026-11-12 (from the agent sandbox — Ollama probed on `127.0.0.1:11435` due to the port-shim quirk in 04-models.md; the owner's own runs on 11434 should match). "Warm" = model already loaded.

## Gemma 4 E4B-it (locked brain) — Ollama, `num_ctx` 4096, `think:false`

| Metric | Value |
|---|---|
| First token (warm, streamed) | **0.67–1.24 s** |
| Generation speed | **13.4–17.2 tok/s** (partial RTX 3050 offload) |
| Prompt eval | ~200–235 tok/s |
| Realistic ~300-word reply | ≈ 28–30 s total, streamed |
| Cold model load | ~15 s, once per `keep_alive` window |

### ⚠️ The thinking trap (critical finding)
This Gemma variant **emits hidden reasoning by default**. On ordinary chat prompts it burned 200–430 eval tokens (24–49 **seconds**) before the first visible word — Ollama returned it as `message.thinking`. Prompt eval was never the bottleneck (370-token prompt: 620 ms).

**Fix:** `think: false` on `/api/chat` — now the gateway default (`.env`: `OLLAMA_THINK=false`). Re-enable per-call for the extractor (Phase 3) if reasoning helps JSON quality.

## qwen3:1.7b (fast fallback) — `think:false`

| Metric | Value |
|---|---|
| Generation | **~115 tok/s** (fits fully in VRAM) |
| Same 300-word reply | ≈ 3–8 s total |
| First token | sub-second warm (5.5 s measured includes cold load) |

**Trade-off:** Gemma talks noticeably better; qwen3:1.7b is ~8× faster. Gemma stays the locked default — switching is one `OLLAMA_MODEL` line in `.env`.

## Phase 1 end-to-end (WS → gateway → Ollama → streamed reply)

- First token **1.24 s**, ~17 tok/s, persona intact, streaming clean.
- P1 done-when ("first token < 2 s on a warm model") **met**.

## Notes

- Ollama's KV prefix cache works across turns (identical 370-token prompt: 620 ms → 257 ms on repeat) — conversation turns get cheaper than the first message.
- Long replies (~400 tokens) take ~30 s on Gemma at current speeds; acceptable for text streaming, worth re-benchmarking if a smaller/faster brain is ever preferred.
- **Extractor (Phase 3):** ~51 output tokens @ ~23 tok/s ≈ **2–3 s** per memory review, runs on the idle timer (default 20 s after the last exchange) — never on the reply path. Chat generation measured 22–25 tok/s in later sessions (KV cache warm).
- **Extraction reliability (found in testing):** the Gemma variant hallucinated a cross-category `supersedes` (replaced the owner's *name* with a study fact). Mitigations shipped: auto-supersede OFF by default (`EXTRACT_SUPERSEDE=false`), category-mismatch guard when on, dedupe upgraded from exact-match to stemmed overlap + containment (rephrases and split-facts both suppressed). Owner Replace on `/memory` remains the correction path.
