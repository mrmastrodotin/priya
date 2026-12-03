# 08 · Research notes — evaluated & decided (newest first)

## Multi-tier memory architecture proposal (owner, 2026-11-13) — partially adopted

Owner proposed: sqlite-vec + FTS5 + Reciprocal Rank Fusion hybrid retrieval; four memory tiers (working / episodic / core-profile / procedural); nightly consolidation; time-decay scoring; async embeddings; brute-force scale ceiling notes.

**Adopted immediately (episode recall hardening):**
- `vec_episodes` (sqlite-vec vec0, float[384]) + `fts_episodes` (FTS5) beside the `episodes` table in the same `data/priya.db`; boot-time backfill for legacy rows.
- Recall = merged candidates (vec top-12 + FTS top-12, keyword rank fused RRF-style, normalised 0–1), scored **55% cosine similarity + 25% recency decay `exp(−age/45d)` + 20% keyword rank**, threshold-filtered, top-3 injected.
- Full in-node cosine scan retained as automatic fallback when the extension can't load.
- Verified at 124-episode scale (see roadmap P4 note).

**sqlite-vec quirks found in probing (Windows, node:sqlite):** explicit `rowid` INSERT binds as REAL → use auto-rowid + a `vec_rowid` mapping column on `episodes`; `distance_metrics=cosine` unsupported in this build → exact cosine computed in JS on candidates; FTS5 is compiled into Node's SQLite ✅ (no dependency); `npm install sqlite-vec` ships `vec0.dll` for win-x64.

**Deferred, with triggers:**
- Persisted raw `messages` table (Tier 1) → **Phase 6**, together with nightly consolidation (raw chats currently live only as diary entries).
- Procedural tier (`skills`, `workflows`, `scheduled_tasks`, Tier 4) → when Priya becomes a tool-using agent (see harness² note below).
- Hybrid retrieval over **facts** → when active facts exceed ~50; at current scale importance-ordered injection is strictly better (small models can miss things a search picks wrongly).

## google-research/harness² (evaluated 2026-11-12) — ❌ do not adopt

## google-research/harness² (evaluated 2026-11-12) — ❌ do not adopt

**What it is:** Google Research framework for "Recursive Agent Harnessing" — auto-optimizes the scaffolding around a fixed LLM (system prompt, guardrails, memory, tool guidance, subagents, skills, scripts, plugins) by proposing harness edits, probing them on tasks, and composing improved harnesses from behavioral contrasts (no ground-truth labels). Apache 2.0; "not an officially supported Google product." Benchmarks: JobBench, LAB, WorkBuddy-Bench (work tasks).

**Verdict:** not a fit.
- Linux + uv + Python 3.12 research stack vs our Windows + Node + Ollama gateway.
- Model-backed runs expect Vertex AI (cloud) — violates the 100%-local principle.
- Optimizes for work-task benchmarks; Priya's success is true memories + companionship, which it doesn't measure.
- Massive machinery for a single-owner chat companion at Phase 2.

**Worth stealing (ideas, not code):**
1. **Owner edits as reward signal** — once the memory page ships (Phase 3), every owner edit/deletion of a fact is a labeled correction. Use it to A/B extractor prompt variants against real transcripts; keep the variant with fewer junk facts. *(Phase 3+ idea: self-tuning extraction.)*
2. **Lessons store** — evidence-backed meta-lessons about how to interact with the owner (style/timing that worked), separate from life facts, feeding back into the persona prompt. *(Phase 6+ idea.)*

**Revisit when:** Priya becomes a tool-using agent (reminders, notes, file ops) — and even then prefer a lightweight Node-native harness tuner over the Python stack.

## Voice models (full analysis in [04-models.md](04-models.md)) — decided

- **Woof** (Underdog TTS) — rejected: English-only 2 voices, no streaming, CC BY-NC. Watchlist.
- **Whistle** (Cactus STT) — rejected: no Hindi/Telugu, not streaming, license + x64-Windows unconfirmed. Watchlist.
- **Kyutai Pocket TTS** — **adopted**: streaming (~200 ms first chunk), zero-shot cloning, CC-BY-4.0. `priya.safetensors` (alba state) locked as Priya's signature voice; owner decision.
- **Kokoro-82M / Piper** — fallbacks (quality / lightest).
- **Full speech-to-speech models** (Moshi, Qwen2.5-Omni, GLM-4-Voice) — rejected: 7B-class, too heavy for CPU-first on this laptop.
