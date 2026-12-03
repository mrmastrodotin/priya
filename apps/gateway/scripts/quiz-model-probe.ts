// Model-backed quiz probe with a synthetic lesson, no memory/database writes.
import assert from "node:assert/strict";
import { streamChat } from "../src/ollama.js";
import { InteractionSession, QUESTION_SCHEMA } from "../src/interactions.js";

const state = new InteractionSession();
state.startQuiz("Synthetic subnetting lesson", "single");
let raw = "";
await streamChat([
  { role: "system", content: "Generate one quiz question using this synthetic lesson ONLY: An IPv4 address has 32 bits. A /24 prefix has 24 network bits and 8 host bits. Question: how many host bits are in /24? Return JSON prompt, 3 option strings, ZERO-based correctIndexes with exactly one index, and explanation. No tools, no extra prose." },
  { role: "user", content: "Generate that one question." },
], { onDelta: part => { raw += part; } }, { format: QUESTION_SCHEMA, think: false });
const parsed = JSON.parse(raw);
const block = state.addQuestion(parsed);
assert.equal(JSON.stringify(block).includes("correctIndexes"), false);
const selected = parsed.correctIndexes.map((index: number) => block.options[index].id);
assert.equal(state.answer(block.id, selected).result.correct, true);
console.log(`PASS: local model returned a validated question (${block.options.length} options), private answer key and deterministic scoring.`);
console.log(block.prompt);
