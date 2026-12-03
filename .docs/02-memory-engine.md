# 02 · Memory Engine

Priya separates memory by purpose while keeping durable records and retrieval indexes in one local SQLite database.

## Memory and knowledge layers

| Layer | Store | Recall | Lifetime |
|---|---|---|---|
| Working conversation | In-memory session | Recent messages; oldest context pruned when the input budget is exceeded | Current connection; reset clears it |
| Owner profile/facts | `facts` + FTS5 + validated embedding BLOBs | Three stable profile/preferences plus question-relevant active facts | Until edited, superseded or deleted |
| Episodic diary | `episodes` + sqlite-vec/FTS5 + embedding BLOBs | Relevant semantic/keyword candidates; actual recency half-life | Stored; stale never-recalled chat episodes archived out of retrieval |
| Saved research | `knowledge` + FTS5 + embedding BLOBs | Question-relevant notes with source URLs | Until deleted |
| Document library | Original files in `data/documents`; `documents`/`doc_chunks` + FTS5 + embedding BLOBs | **All documents by default**, hybrid semantic/lexical recall; explicit single-document focus available | Until removed from the library |
| Procedural skills | Markdown files in `prompts/skills` | Catalog in prompt; selected instructions activated | Until changed/deleted |

Gemma's pretrained knowledge and `live.db` feed cache are separate sources, not owner-memory layers. Uploaded documents do not modify Gemma's weights.

## Upload and recall

```text
file → MarkItDown (local MiniCPM OCR enabled when configured)
     → Markdown → recursive splitter → all-minilm embedding batches
     → atomic SQLite rows/indexes + original on disk

question → one query embedding
         → relevant owner facts + episodes + research + document library
         → bounded prompt with sources → Gemma response
```

Plain text/Markdown bypass conversion because they already contain text. Each uploaded binary is isolated in a UUID directory and the Python bridge runs with `-I` from a trusted directory. A successful upload indexes all accepted passages; exceeding `DOC_MAX_CHUNKS` rejects it explicitly rather than silently truncating it.

`use document <name or #id>` restricts retrieval. `use all documents` clears that restriction. Reset/new connection starts in library mode; newest upload only resolves “this document”/“teach this lesson.” Library mode does not load every document into every prompt—it selects relevant passages.

Semantic search compares embeddings in the same SQLite store. FTS5 and canonical token scans cover exact words/phrases and fallback when embedding is unavailable. A separate vector database is not required. Similarity is approximate; a retrieved passage is evidence to inspect, not proof of a supported answer.

## Durable growth lifecycle

**Observe → queue → extract → score/dedupe → store → diary → consolidate → recall**

1. Successful chat/research exchanges are written to `memory_reviews` locally before idle processing.
2. When idle, the local extractor proposes durable owner facts—not general topic facts or Priya's own claims. Importance/confidence checks and deduplication determine which are retained.
3. A synchronous transaction combines each stage's writes with its completion marker. The diary summary is embedded and saved in a separate stage.
4. Restart recovers queued stages, skipping completed ones; failed stages retry. Successfully processed raw exchanges are removed from the queue.
5. `forget this conversation` cancels pending review rows and guards against late async writes. It is not a command to erase memory already filed earlier; owners can inspect/delete that separately.
6. Reset starts a new working conversation and session key. Existing queued exchanges remain eligible for filing, unless explicitly forgotten.

Automatic supersession remains off by default (`EXTRACT_SUPERSEDE=false`) because small-model corrections can be wrong. Explicit owner edits/supersession are authoritative. Superseded facts remain history but never enter active recall; deleting the replacement does not reactivate the old fact. Confidence markers require confirmation of uncertain extracted facts.

## Embedding provenance and maintenance

Each vector carries model name, dimension count and source-text SHA256. Retrieval rejects missing/mismatched model provenance, malformed/nonfinite vectors and stale text hashes. Edited facts invalidate their vectors immediately; background maintenance re-embeds active facts/research outside the reply path. Deletions also remove index entries transactionally.

Legacy unknown vectors stay lexical-only until repaired:

```text
npm run memory-repair
npm run memory-repair -- --apply
```

Inspection exposes counts only. Apply uses the local embedding model and saved text; it does not ask Gemma to distill documents or rewrite stored content. Take a safety snapshot first. Models with equal dimensions are not automatically semantically compatible.

## Backups and deletion boundaries

Daily snapshots include `priya.db`, original documents and exports. Checkpoint or copy failure does not publish a broken snapshot. Restore validates originals and relocates stored file paths.

Removing a document from the library removes metadata/chunks/FTS entries from retrieval. It does **not** promise secure erasure of original files, old backups, already-retrieved excerpts in conversation history or model-generated summaries. Historical backups follow normal retention; no retroactive backup deletion is performed by this upgrade.

## Verification and limits

See [13-memory-verification.md](13-memory-verification.md). Tests cover persisted storage/recall, corrections/deletion, old-document search, full accepted-document indexing, fallback, restart recovery and cancellation. They do not guarantee perfect extraction/reasoning on all domains.

**OCR is unverified.** The real Moondream known-text probe added invented scene details despite a successful response. Scan-derived material carries visible warnings; exact figures and high-stakes content must be checked against the original.
