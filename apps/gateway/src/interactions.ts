import { randomUUID } from "node:crypto";

export type SelectionMode = "single" | "multiple";
export interface PublicInteraction {
  id: string;
  purpose: "quiz" | "choice";
  selection: SelectionMode;
  prompt: string;
  options: Array<{ id: string; label: string }>;
}
export interface InteractionResult {
  id: string;
  selectedIds: string[];
  correct?: boolean;
  explanation?: string;
  score?: { correct: number; answered: number };
}
interface PrivateInteraction {
  public: PublicInteraction;
  correctIds: string[] | null;
  explanation: string;
  result: InteractionResult | null;
}

export const QUESTION_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    prompt: { type: "string" },
    options: { type: "array", minItems: 2, maxItems: 6, items: { type: "string" } },
    correctIndexes: { type: "array", minItems: 1, maxItems: 6, items: { type: "integer" } },
    explanation: { type: "string" },
  },
  required: ["prompt", "options", "correctIndexes", "explanation"],
} as const;

function text(value: unknown, limit: number, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error(`Invalid ${name}.`);
  return value.trim();
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid interaction.");
  return value as Record<string, unknown>;
}
function options(values: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(values) || values.length < 2 || values.length > 6) throw new Error("A selection needs two to six options.");
  const labels = values.map((value) => text(value, 240, "option"));
  if (new Set(labels.map((label) => label.toLowerCase())).size !== labels.length) throw new Error("Options must be distinct.");
  return labels.map((label, index) => ({ id: `option-${index + 1}`, label }));
}

/** Connection-owned state. Only public questions/results cross the socket. */
export class InteractionSession {
  private current: PrivateInteraction | null = null;
  private totals = { correct: 0, answered: 0 };
  quiz: { topic: string; selection: SelectionMode; previous: string[] } | null = null;

  startQuiz(topic: string, selection: SelectionMode): void {
    this.clear();
    this.quiz = { topic: topic.slice(0, 300), selection, previous: [] };
  }
  clear(): void {
    this.current = null;
    this.quiz = null;
    this.totals = { correct: 0, answered: 0 };
  }
  score(): { correct: number; answered: number } { return { ...this.totals }; }
  stopQuiz(): string {
    const score = this.score();
    const report = score.answered
      ? `Quiz complete: **${score.correct}/${score.answered} correct**. This score counts your submitted selections.`
      : "Quiz stopped. No answers were submitted, so there is no score yet.";
    this.clear();
    return report;
  }
  addQuestion(raw: unknown): PublicInteraction {
    if (!this.quiz) throw new Error("Start a multiple-choice quiz first.");
    const input = object(raw);
    const prompt = text(input.prompt, 1200, "question");
    const choices = options(input.options);
    const indexes = input.correctIndexes;
    if (!Array.isArray(indexes) || !indexes.length || indexes.some((i) => !Number.isInteger(i) || i < 0 || i >= choices.length)) {
      throw new Error("The generated answer key is invalid. Please request another question.");
    }
    if (new Set(indexes).size !== indexes.length || (this.quiz.selection === "single" && indexes.length !== 1)) {
      throw new Error("The generated answer key does not match the selection mode.");
    }
    const explanation = text(input.explanation, 1800, "explanation");
    const publicBlock: PublicInteraction = { id: randomUUID(), purpose: "quiz", selection: this.quiz.selection, prompt, options: choices };
    this.current = { public: publicBlock, correctIds: indexes.map((i) => choices[i].id), explanation, result: null };
    this.quiz.previous.push(prompt);
    this.quiz.previous = this.quiz.previous.slice(-20);
    return publicBlock;
  }
  addChoice(raw: unknown): PublicInteraction {
    const input = object(raw);
    if (input.correctIds !== undefined || input.correctIndexes !== undefined || input.answer !== undefined) throw new Error("Preference choices must not contain an answer key.");
    if (input.selection !== "single" && input.selection !== "multiple") throw new Error("Invalid selection mode.");
    const values = Array.isArray(input.options)
      ? input.options.map((item) => typeof item === "string" ? item : object(item).label)
      : input.options;
    const publicBlock: PublicInteraction = {
      id: randomUUID(), purpose: "choice", selection: input.selection,
      prompt: text(input.prompt, 1200, "choice prompt"), options: options(values),
    };
    this.current = { public: publicBlock, correctIds: null, explanation: "", result: null };
    return publicBlock;
  }
  answer(id: unknown, rawSelected: unknown): { result: InteractionResult; question: PublicInteraction; repeated: boolean } {
    const question = this.current;
    if (typeof id !== "string" || !question || question.public.id !== id) throw new Error("This question is no longer active in this conversation.");
    if (!Array.isArray(rawSelected) || !rawSelected.length || rawSelected.length > 6 || rawSelected.some((value) => typeof value !== "string")) throw new Error("Select an answer before submitting.");
    const selected: string[] = [...rawSelected];
    if (new Set(selected).size !== selected.length || selected.some((value) => !question.public.options.some((option) => option.id === value))) throw new Error("The selected option IDs are invalid.");
    if (question.public.selection === "single" && selected.length !== 1) throw new Error("Select exactly one answer.");
    if (question.result) {
      const same = question.result.selectedIds.length === selected.length && selected.every((id) => question.result!.selectedIds.includes(id));
      if (!same) throw new Error("This answer has already been submitted.");
      return { result: { ...question.result }, question: question.public, repeated: true };
    }
    const result: InteractionResult = { id: question.public.id, selectedIds: selected };
    if (question.correctIds) {
      result.correct = selected.length === question.correctIds.length && selected.every((id) => question.correctIds!.includes(id));
      this.totals.answered++;
      if (result.correct) this.totals.correct++;
      result.explanation = question.explanation;
      result.score = this.score();
    }
    question.result = result;
    return { result, question: question.public, repeated: false };
  }
  next(id: unknown): void {
    if (!this.quiz || !this.current || this.current.public.id !== id || !this.current.result || this.current.public.purpose !== "quiz") throw new Error("Submit the active quiz answer before requesting the next question.");
    // Keep the answered question until its replacement is validated, so a
    // failed generation can be retried without losing the current score.
  }
}

/** A choice fence is data, never a tool invocation or executable HTML. */
export function extractChoice(markdown: string): { markdown: string; choice: unknown | null } {
  const match = [...markdown.matchAll(/(?:^|\n)```choice\s*\n([\s\S]*?)\n```(?:\s*$|\n)/g)].at(0);
  if (!match || match[1].length > 5000) return { markdown, choice: null };
  try { return { markdown: markdown.replace(match[0], "\n").trim(), choice: JSON.parse(match[1]) }; }
  catch { return { markdown, choice: null }; }
}
export function publicQuestionText(block: PublicInteraction): string {
  return [block.prompt, ...block.options.map((o, index) => `${index + 1}. ${o.label}`)].join("\n");
}
export function publicAnswerText(question: PublicInteraction, result: InteractionResult): string {
  const labels = question.options.filter((o) => result.selectedIds.includes(o.id)).map((o) => o.label);
  return `For “${question.prompt}”, I selected: ${labels.join("; ")}.`;
}
