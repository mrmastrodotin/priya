// Measures the real agent-context budget pieces so the trimmer is sized from
// numbers rather than guesses. Fixture-only; performs no tool calls.
import { config } from "../src/config.js";
import { toolInstructions, registerAllTools } from "../src/tools/index.js";
import { registeredTools } from "../src/tools/registry.js";
import { readFileSync } from "node:fs";
import { root } from "../src/config.js";
import { MemoryStore } from "../src/memory.js";

const memory = new MemoryStore(":memory:");
registerAllTools({ memory });
const question = "List my Downloads folder, sorted by size, and tell me the 5 largest files with their sizes.";
const ti = toolInstructions(question);
const persona = readFileSync(`${root}/prompts/persona.md`, "utf8");
const teaching = readFileSync(`${root}/prompts/teaching.md`, "utf8");
const quiz = readFileSync(`${root}/prompts/quiz.md`, "utf8");
console.log(JSON.stringify({
  numCtx: config.numCtx,
  cap: Math.max(8000, Math.floor(config.numCtx * 2.5)),
  persona: persona.length,
  teaching: teaching.length,
  quiz: quiz.length,
  toolInstructions: ti.length,
  question: question.length,
  toolsRegistered: registeredTools().length,
}, null, 1));
