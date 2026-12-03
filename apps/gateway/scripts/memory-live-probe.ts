// Fixture-only live semantic probe; never opens the owner's database.
import assert from "node:assert/strict";
import { MemoryStore } from "../src/memory.js";
import { embedText } from "../src/embeddings.js";
import { retrieveDocChunks } from "../src/documents.js";
import { config } from "../src/config.js";

const memory = new MemoryStore(":memory:");
const results: unknown[] = [];
try {
  const corpus = [
    { name: "refunds.txt", text: "Customers can return unopened goods within thirty days of purchase and receive their money back using the original payment method." },
    { name: "networks.txt", text: "An IPv4 subnet with a /26 prefix contains 64 addresses, of which 62 are usable by hosts." },
    { name: "plants.txt", text: "Basil seedlings should be watered when the top layer of soil feels dry. Avoid leaving roots in standing water." },
  ];
  for (const item of corpus) {
    const id = memory.addDocument(item.name, "fixture-only", 1);
    memory.addDocChunk(id, 0, item.text, await embedText(item.text), config.embedModel);
  }
  const cases = [
    { query: "How long do I have to ask for a reimbursement after buying a product?", expected: "refunds.txt" },
    { query: "How many machines can be assigned addresses in a /26?", expected: "networks.txt" },
    { query: "When should I irrigate my basil seedlings?", expected: "plants.txt" },
    { query: "What is the speed of light in a vacuum?", expected: null },
  ];
  let passed = 0;
  for (const test of cases) {
    const started = performance.now();
    const embedding = await embedText(test.query);
    const hits = retrieveDocChunks(memory, test.query, embedding, { k: 4, minScore: config.docRecallMinSim });
    const pass = test.expected === null ? hits.length === 0 : hits[0]?.name === test.expected;
    if (pass) passed++;
    results.push({ query: test.query, expected: test.expected, pass, milliseconds: Math.round(performance.now() - started), hits: hits.map((hit) => ({ name: hit.name, score: hit.score })) });
  }
  console.log(JSON.stringify({ model: config.embedModel, passed, total: cases.length, results }, null, 2));
  assert.equal(passed, cases.length, "live semantic fixture cases must pass");
} finally { memory.close(); }
