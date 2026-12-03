# 19 · LFM3 Vision Model Decision — 2026-12-04

## Question

The owner asked whether to build around LFM3 (`liquid.ai/blog/lfm3`), which covers
text, image, video and audio input and can emit text and speech. Two sub-questions:
VL-2B or Omni-2B, and how it fits an architecture that will later attach a large
cloud reasoning model.

## Decision

**`LFM3-VL-2B` is Priya's local vision/perception model. Gemma stays the reasoning
brain. Omni is the future path for live audio, not the starting point.**

Configured as:

```dotenv
OLLAMA_OCR_MODEL=hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M
VISION_COORDINATE_SPACE=normalized1000
```

Requires **Ollama ≥ 0.40.12**. The machine was upgraded 0.32.14 → 0.40.19, because
0.32.14 loops forever on "pulling manifest" for this architecture rather than
reporting an error. All existing models were preserved.

## Why VL, not Omni

| | LFM3-VL-2B | LFM3-Omni-2B |
|---|---|---|
| Q4 model + projector | 1.10 + 0.20 GB | 1.10 + 0.29 GB |
| Image input | yes | yes |
| Video input | yes | yes, with soundtrack |
| GUI understanding / grounding | 83.1 / 77.3 | not separately reported |
| Audio input | — | yes, but **macOS-only on Ollama** |
| Output | text | text and speech |

1. **Omni's audio cannot run on Windows through Ollama.** The model card lists
   audio support for macOS only; Windows audio/video needs llama.cpp v0.8+ with
   the `/v1/realtime` WebSocket API. Omni here would be VL plus an encoder that
   cannot be called.
2. **The voice stack is already locked**: Whisper small for STT and Pocket TTS
   with the owner's cloned `priya.safetensors`. Omni's speech output would replace
   the owner's own voice with a generic one — a regression.
3. **Interactive execution needs grounding, not hearing.** The loop is
   screenshot → locate → act → re-screenshot. Audio contributes nothing.
4. **A later large reasoning model raises the value of a specialist.** The local
   model's only job becomes seeing precisely and acting fast.

The swap to Omni is a config change plus a runtime choice, not an agent rewrite:
perception goes through one module (`src/agent/vision.ts`).

## Measurements

The owner's rule was to switch only on evidence. All tests ran locally on the
owner's laptop against the same fixtures the MiniCPM decision used.

### OCR accuracy and speed (3 identical synthetic scanned PDFs)

| Metric | MiniCPM-v4.6:1b | LFM3-VL-2B |
|---|---:|---:|
| Exact normalized transcriptions | 3/3 | **3/3** |
| Important values present | 10/10 | **10/10** |
| Mean word error rate | 0.0 | **0.0** |
| Simple fixture | 11.22 s | **10.41 s** |
| Business fixture | 6.22 s | **5.14 s** |
| Technical fixture | 6.95 s | **5.50 s** |
| Total | 24.39 s | **21.05 s** |

### GUI grounding (1280×720 synthetic app window, known control centres)

One control per query, 40 px tolerance:

| Model | Hits | Mean time per query |
|---|---:|---:|
| MiniCPM-v4.6:1b | **0/3** | 14.85 s |
| LFM3-VL-2B | **2/3** | **0.66 s** |

Individual LFM3 results: Settings within **3 px**, search box within **1 px**,
New Note within 64 px (miss).

MiniCPM had never actually been able to ground controls; this is the first
measurement of that gap.

## The coordinate-space bug this exposed

LFM3 does **not** report pixels. It reports a **0–1000 normalized grid**, verified
by rendering the same fixture at 1280×720, 960×540 and 640×360:

| Control | LFM3 reported | Real pixel | `x/size×1000` |
|---|---|---|---|
| Settings | 100, 914 | 130, 660 | 101.6, 916.7 |
| Search box | 374, 138 | 480, 100 | 375.0, 138.9 |
| New Note | 827, 138 | 1060, 100 | 828.1, 138.9 |

The previous validator treated reported numbers as pixels and therefore rejected
**every correct answer** as out of bounds. That is why the first grounding test
failed with "invalid image coordinates" on a model that was answering correctly.

`coordinateSpaceFor()` now infers the space from the model name (overridable with
`VISION_COORDINATE_SPACE`), and `toPixels()` converts before validation.

The owner's stated rule is enforced as written:

```
X_pixel = X_model / 1000 * W_screen
Y_pixel = Y_model / 1000 * H_screen
```

On 1920×1080, a reported (750, 300) must become (1440, 324). That exact case is a
permanent assertion in `scripts/agent-turn-test.ts`.

**Scale against the capture, not the DPI-scaled size.** This machine reports
1536×864 logical at 125% DPI, but a full-screen capture is 1920×1080 physical.
Conversion therefore uses the screenshot's own width and height, which is also
what the provider expects.

## Who scales what

Only one layer converts, and the conversion is against the capture:

1. `locateControl()` — model grid → **capture pixels**.
2. `mcp.computer.computer` — capture pixels are forwarded **unchanged**; the
   upstream provider maps image pixels to screen pixels internally.
3. `inputGuard()` refuses any coordinate outside the analyzed capture, so a
   mis-scaled value fails loudly instead of clicking somewhere random.

`locateOnScreen` exists because batching was measured to fail: three controls in
one query gave 1/3 recall, while one query per control gave 1–3 px accuracy.
It is read-only — no `prepare()`, no approval, no input.

End-to-end at the owner's real capture size (1920×1080, synthetic window):

| Control | Reported | Actual | Error |
|---|---|---:|---:|
| Settings button | 192, 988 | 195, 990 | **4 px** |
| Search notes box | 718, 150 | 720, 150 | **2 px** |
| New Note button | 1588, 150 | 1590, 150 | **2 px** |

3/3 located, ~1.2–2.9 s per query.

## Known limitations

- **Batch grounding is weak.** Asking for three controls at once returned only
  1/3. `locateControl()` therefore asks for one named control at a time, which is
  all the action loop needs. Do not batch targets with this model.
- **Not pixel-exact everywhere.** One of three controls was 64 px off. Callers
  must keep re-screenshotting after input and must not assume a click landed.
- **Coordinates are clamped** inside the image, so a wrong answer becomes a
  wrong-but-valid point. The re-screenshot step is the real safety net.
- **Ollama 0.40.19 is required.** Older builds hang on manifest parsing for this
  architecture.
- **No video or audio path yet.** Both need llama.cpp v0.8+; nothing here claims
  otherwise.

## Verification commands

```powershell
# OCR accuracy/speed against the existing fixtures
python -I apps/gateway/scripts/ocr-compare.py --model "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M" --output .auto/lfm3-vl-ocr-comparison.json

# Synthetic app-window fixture, then single-target grounding
node  apps/gateway/scripts/grounding-fixture.mjs
node  apps/gateway/scripts/grounding-single.mjs "hf.co/LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M"

# End-to-end at the owner's real capture size (1920x1080): 3/3 within 4px
npx tsx apps/gateway/scripts/click-e2e-test.ts

# Full pipeline through the real converter and embedding store
npx tsx apps/gateway/scripts/ocr-ingestion-probe.ts
```

All fixtures are synthetic and locally generated. No real screen was captured and
no mouse or keyboard input was performed.

## License

LFM Open License v1.0: commercial use permitted below USD 10M annual revenue, with
attribution and NOTICE requirements on redistribution.
