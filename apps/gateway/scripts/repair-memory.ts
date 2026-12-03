import fs from "node:fs";
import { config, dataRoot } from "../src/config.js";
import { MemoryStore, type EmbeddingRepairCandidate } from "../src/memory.js";
import { embedText } from "../src/embeddings.js";

const apply = process.argv.includes("--apply");
const file = `${dataRoot}/priya.db`;
if (!fs.existsSync(file)) throw new Error("No existing memory database at configured PRIYA_DATA_DIR");
const memory = new MemoryStore(file);
try {
  const before = memory.embeddingIndexStatus(config.embedModel);
  console.log(JSON.stringify({ model: config.embedModel, apply, before }, null, 2));
  if (!apply) {
    console.log("Inspection only: use --apply to re-embed saved text locally. Take a safety snapshot first. No Gemma distillation; original content is unchanged.");
  } else {
    let indexed = 0;
    let failed = 0;
    const attempted = new Set<string>();
    while (true) {
      const pending = memory.getEmbeddingRepairCandidates({ model: config.embedModel, limit: 10_000 })
        .filter((item) => !attempted.has(`${item.kind}:${item.id}`)).slice(0, 32);
      if (!pending.length) break;
      for (const item of pending) {
        const key = `${item.kind}:${item.id}`;
        attempted.add(key);
        try {
          const embedding = await embedText(item.text, { model: config.embedModel });
          const setters: Record<EmbeddingRepairCandidate["kind"], () => boolean> = {
            fact: () => memory.setFactEmbedding(item.id, embedding, config.embedModel, item.text),
            knowledge: () => memory.setKnowledgeEmbedding(item.id, embedding, config.embedModel, item.text),
            episode: () => memory.setEpisodeEmbedding(item.id, embedding, config.embedModel, item.text),
            doc_chunk: () => memory.setDocChunkEmbedding(item.id, embedding, config.embedModel, item.text),
          };
          if (setters[item.kind]()) indexed++;
          console.log(`repair ${key}: indexed=${indexed}, failed=${failed}`);
        } catch (err) {
          failed++;
          console.error(`repair ${key} failed (retry next run): ${(err as Error).message}`);
        }
      }
    }
    console.log(JSON.stringify({ indexed, failed, after: memory.embeddingIndexStatus(config.embedModel) }, null, 2));
    if (failed) process.exitCode = 1;
  }
} finally { memory.close(); }
