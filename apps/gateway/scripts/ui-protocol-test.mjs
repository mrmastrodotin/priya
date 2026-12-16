// Narrow UI protocol regression tests, with no personal database or model calls.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
import ts from "typescript";
import { ActionConfirmations } from "../src/confirmations.js";
import { InteractionSession, QUESTION_SCHEMA, extractChoice, publicQuestionText, publicAnswerText } from "../src/interactions.js";
import { createToolMarkupStreamFilter, stripInternalMarkup } from "../src/sanitize.js";

const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const handler = source.slice(source.indexOf('wss.on("connection"'), source.indexOf('server.listen('));
const javascript = ts.transpileModule(handler, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None } }).outputText;
let onConnection;
let resetCount = 0;
let modelGate = null;
let speechGate = null;
const events = [];
const timeouts = new Set();
const config = { extractIdleMs: 600000, extractEnabled: true, voiceEnabled: true, searchEnabled: false, liveEnabled: false };
const fakeSession = { reset() { resetCount++; }, push() {} };
const context = vm.createContext({
  wss: { on(name, callback) { if (name === "connection") onConnection = callback; } },
  sessions: { for() { return fakeSession; } }, config,
  send(_client, event) { events.push(event); }, log() {}, Buffer, randomUUID,
  activeRequests: 0,
  browserRunners: new Set(), browserApprovals: new Set(), selfApprovals: { clear() {}, current() { return null; } }, lifecycle: { stopping: false },
  tasks: {}, createTaskEngine() { return { clear() {}, pending: false }; },
  ActionConfirmations,
  // Browser approval lane: the fixture keeps it inert so no OS action can run.
  createBrowserApprovals({ send }) {
    void send;
    return { propose: () => "Awaiting your approval.", confirm: async () => "nothing to confirm", cancel: () => "nothing to cancel", clear() {}, current: () => null };
  },
  InteractionSession, QUESTION_SCHEMA, extractChoice, publicQuestionText, publicAnswerText,
  reviews: { cancel() {}, enqueue() {} },
  FORGET_RE: /^forget this conversation$/i,
  QUIZ_START_RE: /^quiz me( on [\w ]+)?$/i,
  QUIZ_STOP_RE: /^stop quiz$/i, RESEARCH_RE: /^research (.+)$/i,
  REMIND_RE: /remind/i, LIVE_CMDS: [], WIKI_RE: /^wiki (.+)$/i, DEFINE_RE: /^define (.+)$/i,
  memory: {
    listPendingReminders() { return []; }, listDocuments() { return []; },
    findDocumentByName() { return { id: 42, name: "fixture.md" }; }, deleteReminder() { return true; },
    enqueueReview() { return 1; }
  }, lastDocId: null, lastDocName: "", skillsPromptBlock() { return ""; }, getSkill() { return null; },
  documentScope() { return null; },
  toolHint() { return ""; }, parseToolCall() { return null; },
  isUnifiedVision() { return true; }, isTaskRequest() { return false; },
  createToolMarkupStreamFilter, stripInternalMarkup,
  // Cloud escalation is owner-named only; this fixture keeps it off so chat stays local.
  wantsEscalation() { return false; }, stripEscalationTrigger(text) { return text; },
  escalationStatus() { return { configured: false, enabled: false, model: "", endpointHost: null }; },
  async escalateToCloud() { return { ok: false, text: "", reason: "disabled in fixture" }; },
  async buildMessages(_session, text) { return [{ role: "user", content: text }]; },
  async streamChat(_messages, callbacks, opts) {
    if (modelGate) await modelGate;
    callbacks.onDelta(opts?.format ? JSON.stringify({ prompt: "Fixture private question", options: ["First", "Second"], correctIndexes: [1], explanation: "Fixture answer explanation withheld until submission" }) : "Fixture answer");
    return { evalTokens: 2, evalTps: 20, firstTokenMs: 100, totalMs: 200 };
  },
  async speakReply(_ws, _text) { if (speechGate) await speechGate; },
  fetch: async () => ({ ok: true, json: async () => ({ text: "Voice fixture" }) }),
  AbortSignal,
  setTimeout(callback, ms) { const timer = setTimeout(callback, ms); timeouts.add(timer); return timer; },
  clearTimeout(timer) { clearTimeout(timer); timeouts.delete(timer); }
});
vm.runInContext(javascript, context);
const handlers = {};
const ws = { on(name, callback) { handlers[name] = callback; } };
onConnection(ws);
async function request(message) {
  events.length = 0; await handlers.message(JSON.stringify(message)); return events.slice();
}
const terminal = list => list.filter(x => ["done", "error", "reset"].includes(x.type));
try {
  for (const text of ["list reminders", "documents", "use document fixture", "forget this conversation", "research test", "use skill missing"]) {
    const result = await request({ type: "chat", text });
    assert.equal(terminal(result).length, 1, text + " must complete exactly once");
    assert.equal(terminal(result)[0].type, "done");
  }
  assert.equal(terminal(await request({ type: "reset" }))[0].type, "reset");
  assert.equal(resetCount, 1);
  assert.equal(terminal(await request({ type: "chat", text: "start fresh" }))[0].type, "reset");
  assert.equal(resetCount, 2);
  assert.equal(terminal(await request({ type: "chat", text: "/start fresh." }))[0].type, "reset");
  assert.equal(resetCount, 3);
  const result = await request({ type: "chat", text: "Can we discuss a start fresh option?" });
  assert.equal(terminal(result).length, 1);
  assert.equal(result.at(-1).type, "done");

  let finishModel;
  modelGate = new Promise(resolve => { finishModel = resolve; });
  events.length = 0;
  const pending = handlers.message(JSON.stringify({ type: "chat", text: "Long request" }));
  await Promise.resolve();
  await handlers.message(JSON.stringify({ type: "chat", text: "start fresh" }));
  assert.equal(resetCount, 3, "start fresh must not mutate an active conversation");
  assert.equal(events.at(-1).nonfatal, true, "busy rejection must not unlock active request");
  finishModel(); await pending; modelGate = null;
  assert.equal(events.at(-1).type, "done");

  let finishSpeech;
  speechGate = new Promise(resolve => { finishSpeech = resolve; });
  events.length = 0;
  const voice = handlers.message(JSON.stringify({ type: "voice", audio: "YWJj" }));
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(events.some(x => x.type === "done"), false, "voice must not complete before TTS");
  finishSpeech(); await voice; speechGate = null;
  assert.equal(events.at(-1).type, "done");
  assert.equal(terminal(events).length, 1);
  const quiz = await request({ type: "chat", text: "Give me a multiple-choice quiz on subnetting" });
  const block = quiz.find(event => event.type === "interaction").interaction;
  assert.equal(JSON.stringify(quiz).includes('correctIndexes'), false);
  assert.equal(JSON.stringify(quiz).includes('withheld'), false);
  assert.equal(quiz.some(event => event.type === 'delta'), false, 'private JSON must not be streamed');
  const answered = await request({ type: 'interaction_answer', interactionId: block.id, selectedIds: ['option-2'] });
  assert.equal(answered.find(event => event.type === 'interaction_result').result.correct, true);
  assert.equal(answered.find(event => event.type === 'interaction_result').result.score.answered, 1);
  const repeat = await request({ type: 'interaction_answer', interactionId: block.id, selectedIds: ['option-2'] });
  assert.equal(repeat.find(event => event.type === 'interaction_result').result.score.answered, 1);
  const next = await request({ type: 'interaction_next', interactionId: block.id });
  assert.notEqual(next.find(event => event.type === 'interaction').interaction.id, block.id);
  const stopped = await request({ type: 'chat', text: 'stop quiz' });
  assert.match(stopped.find(event => event.type === 'done').reply, /1\/1 correct/);
  const stale = await request({ type: 'interaction_answer', interactionId: block.id, selectedIds: ['option-2'] });
  assert.equal(stale.at(-1).type, 'error');

  // Verify normal chat emits thinking events separately and strips leaked [TOOL:] from deltas and done.reply.
  context.streamChat = async (_messages, callbacks) => {
    callbacks.onThinking?.("Checking silently");
    callbacks.onDelta('Here is it. [TOOL: unknownTool {"a":1}]');
    return { evalTokens: 2, evalTps: 20, firstTokenMs: 100, totalMs: 200 };
  };
  const filtered = await request({ type: "chat", text: "Hello there" });
  assert.equal(filtered.find(e => e.type === "thinking")?.text, "Checking silently");
  const joinedDeltas = filtered.filter(e => e.type === "delta").map(e => e.text).join("");
  assert.equal(joinedDeltas.includes("[TOOL:"), false);
  assert.equal(filtered.at(-1).reply, "Here is it.");
  const page = fs.readFileSync(new URL("../../../web/index.html", import.meta.url), "utf8");
  assert.equal(page.includes('id="newChat"'), false, "new conversation must not appear in the menu");
  assert.equal(page.includes('newChat.'), false, "removed button must not leave runtime references");
  assert.equal(page.includes('data-say='), false, "chat must not expose suggested prompts");
  assert.equal(page.includes('prompt-chip'), false, "suggestion styling must stay removed");
  assert.equal(page.includes('class="chat-shell is-empty"'), true, "fresh chat starts with a centered composer");
  assert.equal(page.includes('shell.classList.remove("is-empty")'), true, "messages switch to a bottom composer");
  assert.equal(page.includes('.composer:focus-within'), false, "focus must not highlight the entire composer");
  console.log("PASS: command terminals, start fresh, busy guard, voice/TTS ordering, minimal menu and centered composer.");
} finally {
  for (const timer of timeouts) clearTimeout(timer);
}
