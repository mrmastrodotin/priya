# Local OCR Model Comparison — 2026-11-16

## Decision

Use **`minicpm-v4.6:1b`** as Priya's local OCR model instead of Moondream. The owner's condition was to switch only if it performed better. This decision is based on three identical locally-generated scanned PDF fixtures through the actual MarkItDown/OCR bridge.

The installed tag is vision-capable, approximately 1.6 GB. Gemma remains the reasoning model and all-minilm remains the embedding model. No document content was sent to a remote service.

## Results

| Metric | Moondream | MiniCPM-v4.6:1b |
|---|---:|---:|
| Exact normalized transcriptions | 0/3 | **3/3** |
| Important values present | 4/10 | **10/10** |
| Mean word error rate, including extra commentary | 12.5 | **0.0** |
| Simple fixture wall time | 10.38 s | 11.22 s |
| Business fixture wall time | 4.97 s | 6.22 s |
| Technical fixture wall time | 4.47 s, empty result | 6.95 s |

Word error rate can exceed 1 because invented commentary is counted as insertions. Timings include converter overhead and model warm/cold effects; they are not controlled performance benchmarks. MiniCPM was slightly slower here, but retained the text instead of replacing it with descriptions.

Fixtures:

1. `HELLO PRIYA 42`.
2. `Invoice: INV-2026-104`, `Revenue: 1450.75 INR`, `Refund deadline: 30 days`.
3. `IPv4 subnet: 192.168.1.0/26`, `Usable hosts: 62`, `Dose: 0.5 mg (test data only)`.

Raw reports: `.auto/moondream-ocr-comparison.json`, `.auto/minicpm-ocr-comparison.json`.

Run comparison via `python -I apps/gateway/scripts/ocr-compare.py --model minicpm-v4.6:1b --output <local-report.json>`. The script creates isolated synthetic PDFs and calls the local bridge only.

## Full ingestion confirmation

`ocr-ingestion-probe.ts` passed the actual pipeline using a synthetic image-only PDF:

```text
scan -> MarkItDown + MiniCPM -> Markdown containing HELLO PRIYA 42
     -> recursive splitter -> all-minilm:l6-v2 (384 dimensions)
     -> SQLite -> retrieved source document:1#chunk:0
```

The converted passage and valid vector persisted in the test store. OCR status/warnings were preserved. No personal database was opened by this probe.

## Configuration

`config.docOcrModel` and `.env.example` now default to `minicpm-v4.6:1b`; an explicit `OLLAMA_OCR_MODEL` environment override still wins. The active `.env` had no OCR model override at the time of this change. An already-running gateway loads its configuration at startup, so use its normal restart to pick up the new default.

## Limits

This is **not OCR certification**. Tests use clear English text, Latin identifiers and numbers, not handwriting, dense tables, rotated pages, Telugu or degraded camera photos. Vision outputs remain **OCR—unverified**, and precise/high-stakes values must be checked against originals. Moondream remains installed; it is not selected by default. Previously indexed Moondream content is not silently reconverted—re-upload those original scans to obtain new extraction.

Source for tag details: https://ollama.com/library/minicpm-v4.6:1b. Local tests, not advertised benchmark claims, determined the switch.
