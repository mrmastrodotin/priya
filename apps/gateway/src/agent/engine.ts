import { config } from "../config.js";
import { embedText } from "../embeddings.js";
import type { MemoryStore } from "../memory.js";
import { streamChat, type ChatMessage, type ChatStats } from "../ollama.js";
import { registeredTools, parseToolCall, type ToolExecutionContext } from "../tools/registry.js";
import { plannerRules } from "./prompt.js";
import { TaskStore } from "./taskStore.js";
import { createTurnRunner, type TurnResult } from "./turn.js";

export interface EngineStartOptions { authorize?: (name: string, args: Record<string, unknown>, question: string) => boolean }
export interface EngineOptions {
  memory: MemoryStore;
  tasks?: TaskStore;
  channel?: string;
  log: (message: string) => void;
  chat?: typeof streamChat;
  screenshot?: (context: ToolExecutionContext) => Promise<string>;
  observe?: (turn: NonNullable<ReturnType<typeof createTurnRunner>["turn"]>, question: string, context: ToolExecutionContext) => Promise<string>;
  maxComputerSteps?: number;
  maxSteps?: number;
  embed?: (text: string) => Promise<Float32Array>;
  /** Reason and execute one step at a time instead of pushing a full upfront plan. */
  stepByStep?: boolean;
  /** Feed screenshot images directly into the main model stream. */
  unifiedVision?: boolean;
  /** Enable per-step thinking tokens during task execution. */
  think?: boolean;
  onThinking?: (text: string, step?: number) => void;
  onStep?: (info: { step: number; phase: "thinking" | "tool" | "observe"; detail: string }) => void;
}
interface Current { runner: ReturnType<typeof createTurnRunner>; taskId: number | null; strategyIds: number[]; title: string | null; actions: string[] }

/** Requests that deserve a multi-step task rather than a plain chat reply. */
const ACTION_RE = /\b(write|save|store|patch|edit|refactor|fix|copy|move|delete|remove|rename|run|execute|build|compile|install|open|launch|start\s+(?:the\s+)?app|screenshot|click|type|press|scroll|play|navigate|browse|minimize|minimise|maximize|maximise|restore|close|hide|focus|switch|resize|drag|hover|select|zoom|mute|unmute|pause|stop|toggle|refresh|reload|organize|send|reply\s+to|search\s+for|find|list|show\s+me|check\s+(?:my|the)|inspect|clean|backup|export|summari[sz]e\s+(?:my|the)|(?:is|are)\s+(?:there\s+)?any\b.*\b(?:file|folder|director(?:y|ies)|download|desktop|document|window|tab|app)s?)\b/i;

export function isTaskRequest(question: string): boolean {
  return ACTION_RE.test(question);
}
const PLAN_SCHEMA = { type: "object", properties: { title: { type: "string" }, steps: { type: "array", items: { type: "string" } } }, required: ["title", "steps"] } as const;
const MAX_LIBRARY = 200;
const LEARN_MIN_ACTIONS = 2;
const DUPLICATE_SCORE = 0.7;

/** Cross-channel FIFO: one planned task runs at a time on this single-Ollama laptop. */
let taskChain: Promise<unknown> = Promise.resolve();
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = taskChain.then(work, work);
  taskChain = run.then(() => undefined, () => undefined);
  return run;
}

function verifyNote(name: string, args: Record<string, unknown>, result: string): string | undefined {
  if (result.startsWith("ERROR:")) {
    const extra = /Screenshot\/cursor actions do not accept/i.test(result)
      ? ' Pass ONLY {"action":"get_screenshot"} with NO text or coordinate field.'
      : (name.startsWith("mcp.computer.")
        ? " Computer MCP failed; do not repeat it — use windowControl or uiInspect/uiAction if applicable, or stop honestly."
        : "");
    return `Treat this as a failure.${extra} Do not retry the identical call; adjust the approach once or stop honestly.`;
  }
  if (/^(patchFile|writeOrEditFile|copyOrMoveFile)$/.test(name)) return "Before declaring success, confirm the change with readFileContent (or listDirectory).";
  if (/^(runPowerShell|terminal_exec)$/.test(name)) return "Read the exit code in this result; a nonzero exit is a failure, not a success.";
  if (name.startsWith("mcp.computer.") && args.action !== "get_screenshot" && args.action !== "get_cursor_position") return "Take get_screenshot and check the visible outcome before any further input or success claim.";
  if (name === "openApplication") return "The application is now open. Do NOT launch it again; take mcp.computer.computer get_screenshot and continue with the next step from what is visible.";
  if (name === "locateOnScreen") return "Pass these exact x,y and the same captureId to one computer input action; do not locate the same control again unless the screenshot changed.";
  if (/^(sendEmail|notifyMeOnWhatsApp|send_whatsapp|sendWhatsAppFile)$/.test(name)) return "The tool result is authoritative; never claim delivery beyond it.";
  if (name === "listDirectory" && result.includes('"truncated":true')) {
    return 'This listing was truncated and did not include every entry in the directory. Before concluding something is absent, check remaining files with a higher limit, sortBy:"size", or searchFiles using query:"*" and relevant extensions for the requested file type.';
  }
  return undefined;
}

export function createTaskEngine(options: EngineOptions) {
  const memory = options.memory;
  const tasks = options.tasks ?? new TaskStore(":memory:");
  const chat = options.chat ?? streamChat;
  const embed = options.embed ?? embedText;
  const channel = options.channel ?? "unknown";
  let current: Current | undefined;
  const clear = (): void => {
    if (!current) return;
    current.runner.clear();
    if (current.taskId) tasks.update(current.taskId, { status: "cancelled" });
    current = undefined;
  };
  const shared = { chat: options.chat, screenshot: options.screenshot, observe: options.observe,
    unifiedVision: options.unifiedVision, think: options.think, onThinking: options.onThinking, onStep: options.onStep,
    maxComputerSteps: options.maxComputerSteps, maxSteps: options.maxSteps };
  const buildRunner = (taskLike: boolean, authorize?: EngineStartOptions["authorize"]) => createTurnRunner({
    ...shared, authorize,
    ...(taskLike ? {
      errorTolerance: 1,
      stopGate: true,
      verify: verifyNote,
      onResult: (info) => {
        const active = current;
        if (!active?.taskId) return;
        const detail = JSON.stringify(info.args ?? {}).slice(0, 120);
        active.actions.push(`${info.name}(${detail})`);
        tasks.update(active.taskId, { stepIndex: info.steps, observation: `${info.name}: ${info.result.slice(0, 180)}`, actions: active.actions });
      },
    } : {}),
  });

  /** Verified successes become reusable strategy templates; failures only decay consulted ones. */
  const learn = async (active: Current, reply: string): Promise<void> => {
    if (!active.taskId || active.actions.length < LEARN_MIN_ACTIONS) return;
    const row = tasks.get(active.taskId);
    if (!row) return;
    let vector: Float32Array | null = null;
    try { vector = await embed(row.question); } catch { /* lexical dedupe still works */ }
    const similar = memory.strategyCandidates(row.question, 1, vector);
    if (similar.length && similar[0].score >= DUPLICATE_SCORE) return;
    if (memory.countStrategies() >= MAX_LIBRARY) {
      const learned = memory.listStrategies(500).filter((item) => String(item.source) === "learned")
        .sort((a, b) => (Number(a.success_count) - Number(a.fail_count)) - (Number(b.success_count) - Number(b.fail_count)));
      if (learned.length) memory.deleteStrategy(Number(learned[0].id));
    }
    memory.addStrategy({ trigger: row.question, category: "learned", source: "learned",
      body: `Verified sequence for "${row.title}": ${active.actions.join(" -> ")}. Reply that satisfied the owner: ${reply.slice(0, 300)}` });
    options.log(`learned strategy from task ${active.taskId}`);
  };

  const finalize = async (result: TurnResult): Promise<TurnResult> => {
    const active = current;
    if (!active) return result;
    if (result.pending) {
      if (active.taskId) tasks.update(active.taskId, { status: "awaiting_approval" });
      return result;
    }
    const failed = result.reply.startsWith("ERROR:") || result.reply.startsWith("I stopped:") || result.reply.includes("limit reached") || result.reply.includes("not authorized");
    const outcome = failed ? "failed" : "success";
    if (active.taskId) {
      tasks.update(active.taskId, { status: failed ? "failed" : "done", result: result.reply, error: failed ? result.reply.slice(0, 300) : null });
      const row = tasks.get(active.taskId);
      if (row) tasks.recordTrajectory({ taskId: row.id, channel, question: row.question, title: row.title,
        plan: row.plan, actions: active.actions, strategies: row.strategyIds, outcome, reply: result.reply });
    }
    if (active.strategyIds.length) memory.recordStrategyOutcome(active.strategyIds, !failed);
    if (!failed) await learn(active, result.reply);
    options.log(failed ? `task failed: ${active.title ?? "untitled"}` : `task done: ${active.title ?? "untitled"}`);
    current = undefined;
    return result;
  };

  const planTask = async (question: string): Promise<{ title: string; steps: string[]; strategyIds: number[]; strategyBlock: string } | null> => {
    let vector: Float32Array | null = null;
    try { vector = await embed(question); } catch { /* lexical strategy retrieval still works */ }
    const strategies = memory.strategyCandidates(question, 2, vector).filter((item) => item.score > 0.12);
    const strategyBlock = strategies.map((item) => `- Proven strategy (${item.source}): ${item.body.slice(0, 600)}`).join("\n");
    let raw = "";
    await chat(
      [{ role: "system", content: `${plannerRules}\nEnabled tools: ${registeredTools().join(", ")}` },
       { role: "user", content: `Owner request: ${question.slice(0, 1200)}${strategies.length ? `\n\nProven strategies:\n${strategies.map((item) => `- ${item.trigger}: ${item.body.slice(0, 500)}`).join("\n")}` : ""}` }],
      { onDelta: (piece) => { raw += piece; } },
      { format: PLAN_SCHEMA, think: false, signal: AbortSignal.timeout(90_000), maxOutputChars: 4000 },
    );
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return null; }
    const plan = parsed as { title?: unknown; steps?: unknown };
    if (typeof plan.title !== "string" || !Array.isArray(plan.steps)) return null;
    const steps = plan.steps.filter((step): step is string => typeof step === "string" && step.trim().length > 0)
      .map((step) => step.trim().slice(0, 200)).slice(0, 6);
    if (!steps.length) return null;
    return { title: plan.title.trim().slice(0, 200), steps, strategyIds: strategies.map((item) => item.id), strategyBlock };
  };

  return {
    clear,
    get pending() { return Boolean(current?.runner.pending); },
    get active() { return Boolean(current); },
    get turn() { return current?.runner.turn; },
    status() {
      if (!current?.taskId) return { active: false, awaitingApproval: false };
      const row = tasks.get(current.taskId);
      return { active: true, awaitingApproval: Boolean(current.runner.pending), taskId: current.taskId,
        title: row?.title ?? current.title, step: row?.stepIndex ?? 0, plan: row?.plan ?? [] };
    },
    async start(messages: ChatMessage[], question: string, initialReply?: string, initialStats?: ChatStats,
      startOptions?: EngineStartOptions): Promise<TurnResult> {
      if (current) throw new Error("An existing task is active or awaiting approval; cancel it first");
      const alreadyAction = initialReply !== undefined && parseToolCall(initialReply) !== null;
      const taskLike = alreadyAction || ACTION_RE.test(question);
      if (!taskLike) return await buildRunner(false, startOptions?.authorize).start(messages, question, initialReply, initialStats);

      // Serialized from the first await: a second start cannot slip past planning.
      const runner = buildRunner(true, startOptions?.authorize);
      const mine: Current = { runner, taskId: 0, strategyIds: [], title: null, actions: [] };
      current = mine;
      return enqueue(async () => {
        try {
          if (options.stepByStep) {
            let vector: Float32Array | null = null;
            try { vector = await embed(question); } catch { /* lexical strategy retrieval still works */ }
            const strategies = memory.strategyCandidates(question, 2, vector).filter((item) => item.score > 0.12);
            const strategyBlock = strategies.map((item) => `- Proven strategy (${item.source}): ${item.body.slice(0, 600)}`).join("\n");
            const title = question.trim().slice(0, 80) || "Untitled task";
            const systemPrompt = messages[0]?.content ?? "";
            mine.taskId = tasks.create({ title, question, plan: [question.trim().slice(0, 200)], systemPrompt, strategyIds: strategies.map((item) => item.id) });
            mine.strategyIds = strategies.map((item) => item.id);
            mine.title = title;
            const planned = [...messages];
            const stepMessage: ChatMessage = {
              role: "system",
              content: `## Step-by-step execution\nThink concisely one step at a time. Observe the current state (or attached screenshot directly). If you already have enough evidence to answer the owner's request, respond directly in 1–2 short, clear sentences with no unnecessary explanation, no tool names, and NO [TOOL: ...] marker. Otherwise, emit ONLY ONE [TOOL: ...] call matching the exact argsSchema from the system prompt for the immediate next step, wait for the result, verify it, and continue until done.${strategyBlock ? `\n\n## Proven strategy reference\n${strategyBlock}` : ""}`,
            };
            planned.splice(1, 0, stepMessage);
            options.log(`task started (step-by-step): ${title}`);
            return await finalize(await runner.start(planned, question, initialReply, initialStats));
          }
          const plan = await planTask(question).catch(() => null);
          if (current !== mine) throw new Error("Task was cancelled while planning or queued");
          if (!plan) {
            // No usable plan: run the plain reply loop on a runner that stays
            // reachable through `current`. Previously a second runner was built
            // and started while `current.runner` was never started, so an
            // approval prompt from this fallback run had no turn to resume and
            // crashed with "reading 'signal' of undefined". taskId stays 0, so
            // no task row, trajectory or learned strategy is recorded.
            const fallback = buildRunner(false, startOptions?.authorize);
            current = { runner: fallback, taskId: 0, strategyIds: [], title: null, actions: [] };
            return await finalize(await fallback.start(messages, question, initialReply, initialStats));
          }
          const systemPrompt = messages[0]?.content ?? "";
          mine.taskId = tasks.create({ title: plan.title, question, plan: plan.steps, systemPrompt, strategyIds: plan.strategyIds });
          mine.strategyIds = plan.strategyIds; mine.title = plan.title;
          const planned = [...messages];
          const planMessage: ChatMessage = { role: "system", content: `## Task plan — follow it, adapt only on real evidence, verify the final change\n${plan.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}${plan.strategyBlock ? `\n\n## Proven strategy template\n${plan.strategyBlock}` : ""}\nOne tool per response. Never claim success without the verification result.` };
          planned.splice(1, 0, planMessage);
          options.log(`task planned: ${plan.title} (${plan.steps.length} steps)`);
          return await finalize(await runner.start(planned, question, initialReply, initialStats));
        } catch (error) { clear(); throw error; }
      });
    },
    async resume(result: string): Promise<TurnResult> {
      if (!current) throw new Error("No pending task to resume");
      const active = current;
      return enqueue(async () => {
        try { return await finalize(await active.runner.resume(result)); }
        catch (error) { clear(); throw error; }
      });
    },
    /** Continue the newest interrupted/awaiting task after a restart; approval state cannot survive restarts. */
    async resumeLatest(): Promise<{ reply: string } | null> {
      if (current) throw new Error("An existing task is active or awaiting approval; cancel it first");
      const row = tasks.latestActive();
      if (!row) return null;
      if (row.status === "awaiting_approval") {
        tasks.update(row.id, { status: "cancelled", error: "approval state was lost after restart" });
        return { reply: "That task was waiting for your YES/NO and the connection changed; it was cancelled. Ask me again and I will redo it." };
      }
      return enqueue(async () => {
        const runner = buildRunner(true);
        const mine: Current = { runner, taskId: row.id, strategyIds: row.strategyIds, title: row.title, actions: [...row.actions] };
        current = mine;
        try {
          const planned: ChatMessage[] = [
            { role: "system", content: row.systemPrompt || "You are a careful local task executor." },
            { role: "user", content: `Original owner task: ${row.question}\nPlan:\n${row.plan.map((step, index) => `${index + 1}. ${step}`).join("\n")}\nIt stopped after step ${row.stepIndex}. Last observed result: ${row.observation || "none recorded"}. Continue from the next undone step; re-verify anything uncertain. One tool per response.` },
          ];
          options.log(`task resumed: ${row.title}`);
          return await finalize(await runner.start(planned, row.question));
        } catch (error) { clear(); throw error; }
      });
    },
  };
}
export type TaskEngine = ReturnType<typeof createTaskEngine>;
