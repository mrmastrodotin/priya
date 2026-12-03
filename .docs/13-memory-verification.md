# 13 · Memory Upgrade Verification — 2026-11-16

## Delivered behavior

- Global hybrid document recall is now the ordinary-chat default. Single-document focus is optional (`use document <name or #id>` / `use all documents`).
- One query embedding feeds all memory recall in a chat request; tool continuations reuse context.
- Stable owner profile plus relevant active facts, saved research with sources, model-validated episodes and library passages are assembled into a bounded prompt.
- Literal identifiers/quoted phrases avoid related-but-different codes; duplicate chunks within one source are removed before selection.
- Durable idle-review queue survives restart; stage writes/markers commit atomically. Cancellation/shutdown prevent late memory writes. Raw queued exchanges are removed after successful filing.
- Research summarization receives the actual streamed synthesis instead of an empty answer. Empty/malformed summaries are errors, not generic placeholder knowledge.
- Accepted uploads index every chunk in batches of 32. Oversized/invalid uploads fail explicitly and roll back all canonical/index rows. Python runs isolated, and warnings/provenance persist.
- Episode mapping/backfill/archive bugs and FTS deletion ordering are repaired. Updates/deletions invalidate stale vectors and index rows transactionally.
- Backup snapshots include originals and validate checkpoint/copy; an actual pinned SQLite reader now causes checkpoint refusal. Restore relocates document paths and fails without replacing the target if originals are missing.
- Final read-only integration review confirmed quiz question grounding, hard rejection of oversized prompts, bounded tool continuation, one executed tool action per request, and durable enqueue before TTS.

## Reproducible offline checks

Run from `apps/gateway`: `npm run memory-test`.

| Suite | Result | Coverage |
|---|---|---|
| `storage-test.ts` | 9 groups passed | Provenance/dimensions, low-importance fact recall, stable profile, correction/deletion, literal-code collisions, quoted phrases, duplicate chunks, fallback, backfill, vector row IDs, archived exclusion, durable queue |
| `ingestion-test.ts` | 87 checks passed | Full 1451-chunk digital document, tail recall, batches <=32, count/dimension/nonfinite/zero/overflow/HTTP failures, rollback, failed-file cleanup, scaffold rejection, Unicode names, persisted safe warning rendering |
| `review-test.ts` | 20 cases passed | Recovery, staged retries, competing workers/no duplicate writes, crash rollback, cancellation while model/embedding requests run, empty/malformed results, idle scheduling/busy gates, research sources, backup/restore failure protection |
| `memory-e2e-test.ts` | 24 checks passed | Actual ingest/store/recall/prompt modules: older uploads, cross-document evidence, unrelated-query exclusion, follow-ups, corrections, lexical outage fallback, explicit/latest scope, database reopen, deletion, Unicode names, stable profile, research citations |
| `ui-protocol-test.mjs` | Passed | Completion events, start-fresh/reset, busy rejection and voice/TTS terminal ordering |
| `tsc --noEmit` | Passed | Gateway source integration |

The integrated module suite uses disposable SQLite files and mocked embeddings. It is not by itself a full server or model-answer test. Fixture files are generated locally, with no personal uploads or external research calls.

## Real local checks

### Embedding retrieval

`npm run memory-probe` used the installed `all-minilm:l6-v2` and an in-memory fixture corpus: **4/4 passed**.

- Reimbursement paraphrase -> refund passage.
- Number of machines on /26 -> networking passage.
- Irrigate basil -> plant-care passage.
- Speed of light -> no library hits.

Query embedding plus retrieval took 37–50 ms in that small, warm fixture run. These timings are not large-library benchmarks, and retrieval thresholds remain heuristic.

### Real gateway + Gemma

Started a separate gateway on port 3086 with fresh temporary data and background research/live/voice/extraction disabled. The production gateway was not killed or restarted.

1. Uploaded `fixture-policy.txt` with a 30-day refund rule.
2. Uploaded unrelated `fixture-plants.txt` afterwards.
3. Asked about refunds without selecting a document: Gemma answered **30 days**, citing `fixture-policy.txt`, chunk 0.
4. Stopped/restarted that isolated gateway, asked in a new connection: same grounded answer and citation.
5. Deleted the policy, asked in another fresh connection: Gemma said the policy was unavailable and did not invent a deadline.

Observed response latency: roughly 1.6–2.0 s first token and 3.7–4.8 s total on these tiny fixtures. This validates this flow, not perfect answers on every domain.

### Saved-data migration

Before changes, a consistent SQLite safety snapshot plus originals/exports was saved under `backups/memory-upgrade-safety-e4b08cf4-f601-4e09-ba91-cfd4735010a2`.

Inspection found 48 legacy episode vectors and 2 document chunk vectors with unknown provenance. `npm run memory-repair -- --apply` re-embedded those **50 records locally, zero failures**, without changing their source text. Final counts: facts 9/9, research 1/1, active episodes 49/49, document chunks 2/2 valid for the configured model. These are recorded verification-time counts, not fixed application limits.

### OCR — failed accuracy bar

The actual MarkItDown/Moondream bridge on a synthetic scanned PDF containing `HELLO PRIYA 42` returned that text inside invented descriptions of English/Hindi, a banner and layout. **Moondream failed accurate text-only extraction.** A subsequent three-fixture comparison found MiniCPM-v4.6:1b transcribed 3/3 exactly and preserved 10/10 important values versus Moondream's 0/3 and 4/10. MiniCPM is now the OCR default, and its full conversion/embedding/storage/retrieval probe passed. See [14-ocr-comparison.md](14-ocr-comparison.md). Output remains visibly marked **OCR—unverified**: these clear English fixtures do not certify handwriting, degraded scans, dense tables or all languages.

## Honest completion boundary

The tested memory storage, retrieval, correction/deletion, durable review and backup lifecycle passes its regression checks. It is valid to say **the upgraded memory pipeline is implemented and verified on the tested paths**.

Do not equate that with:

- Perfect Gemma factual reasoning or automatic fact-extraction accuracy.
- Certified financial/clinical/research OCR.
- Indexing every page regardless of conversion/OCR failures. “Fully indexed” means all successfully converted accepted chunks, not proven visual-page completeness.
- Secure erasure of backups/original files/prior retrieved excerpts when a library entry is deleted.
- A complete document summary from four retrieved passages.
- Semantic understanding of every language/domain or performance measured on very large libraries.

Existing owner-run services may need their normal restart to load code changes; this task does not forcibly restart them. Indexes/provenance are backward-compatible migrations; keep the safety snapshot until satisfied.
