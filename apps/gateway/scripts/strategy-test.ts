import assert from "node:assert/strict";
import { MemoryStore } from "../src/memory.js";

const memory = new MemoryStore(":memory:");
const vector = (first: number): Float32Array => {
  const out = new Float32Array(384); out[first] = 1; return out;
};
try {
  const fix = memory.addStrategy({ trigger: "fix build or test errors", body: "Run the build; read the first error; patchFile; rerun.", category: "coding", source: "seed" });
  const files = memory.addStrategy({ trigger: "organize or move files", body: "searchFiles first; copyOrMoveFile one per step; verify with listDirectory.", category: "files", source: "seed" });
  assert.equal(memory.countStrategies(), 2); assert.equal(memory.countStrategies("seed"), 2);

  // Deterministic embedding roundtrip with provenance guards.
  assert.equal(memory.setStrategyEmbedding(fix, vector(1), "all-minilm:l6-v2", "fix build or test errors\nRun the build; read the first error; patchFile; rerun."), true);
  assert.equal(memory.setStrategyEmbedding(fix, vector(1), "all-minilm:l6-v2", "tampered"), false);

  const lexical = memory.strategyCandidates("please fix the build errors in my project", 2);
  assert.equal(lexical[0]?.id, fix, "lexical retrieval ranks the matching template");
  const semantic = memory.strategyCandidates("my compile fails", 2, vector(1));
  assert.equal(semantic[0]?.id, fix, "semantic retrieval matches the stored embedding");
  assert.equal(memory.strategyCandidates("greeting only", 2, vector(383)).length, 0, "unrelated queries return nothing");

  memory.recordStrategyOutcome([fix], true);
  memory.recordStrategyOutcome([fix], true);
  memory.recordStrategyOutcome([files], false);
  const ranked = memory.strategyCandidates("errors and files together", 2, vector(1));
  assert.ok(ranked[0] && ranked[0].id !== files.id, "failed templates decay below proven ones");

  const rows = memory.listStrategies(10);
  assert.ok(rows.length === 2 && Number(rows[0].success_count) === 2);
  assert.equal(memory.deleteStrategy(files), true);
  assert.equal(memory.countStrategies(), 1);
  console.log("PASS strategy store: seed CRUD, hybrid retrieval, provenance-guarded embeddings, outcome weighting");
} finally { memory.close(); }
