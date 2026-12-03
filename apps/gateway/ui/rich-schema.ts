export interface RichHooks {
  submit?: (id: string, selectedIds: string[]) => void | Promise<void>;
  next?: (id: string) => void | Promise<void>;
  isBusy?: () => boolean;
}

export interface PublicInteraction {
  id: string;
  purpose: 'quiz' | 'choice';
  selection: 'single' | 'multiple';
  prompt: string;
  options: { id: string; label: string }[];
}

export interface InteractionResult {
  id: string;
  correct?: boolean;
  explanation?: string;
  score?: { correct: number; answered: number };
  selectedIds: string[];
}

export interface ChartSpec {
  type: 'bar' | 'line' | 'pie';
  title: string;
  labels: string[];
  series: { label: string; values: number[] }[];
}

export interface EnhancementContext {
  alive: () => boolean;
  onDispose: (cleanup: () => void) => void;
  download: (text: string, filename: string, mime: string, status: HTMLElement) => void;
}

export interface DiagramAPI {
  render: (host: HTMLElement, source: string, context: EnhancementContext) => Promise<void>;
}
export interface ChartAPI {
  render: (host: HTMLElement, spec: ChartSpec, context: EnhancementContext) => void;
}
export interface RichAPI {
  render: (container: HTMLElement, rawMarkdown: string, hooks?: RichHooks) => void;
  addInteraction: (container: HTMLElement, block: unknown, hooks?: RichHooks) => boolean;
  setResult: (interactionId: string, result: unknown) => boolean;
  setError: (interactionId: string, message?: string) => boolean;
  refreshControls: () => void;
  expireInteractions: (root?: HTMLElement) => void;
  invalidate: (root?: HTMLElement) => void;
  dispose: (root: HTMLElement) => void;
}

declare global {
  interface Window {
    Priya: {
      Rich?: RichAPI;
      RichDiagram?: DiagramAPI;
      RichChart?: ChartAPI;
      [key: string]: unknown;
    };
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}
function keys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}
function identifier(value: unknown): value is string {
  return text(value, 128) && /^[a-zA-Z0-9_-]+$/.test(value);
}

export function publicInteraction(value: unknown): PublicInteraction | null {
  if (!object(value) || !keys(value, ['id', 'purpose', 'selection', 'prompt', 'options']) ||
      !identifier(value.id) || !['quiz', 'choice'].includes(String(value.purpose)) ||
      !['single', 'multiple'].includes(String(value.selection)) || !text(value.prompt, 4000) ||
      !Array.isArray(value.options) || value.options.length < 2 || value.options.length > 12) return null;
  const ids = new Set<string>();
  const options: PublicInteraction['options'] = [];
  for (const option of value.options) {
    if (!object(option) || !keys(option, ['id', 'label']) || !identifier(option.id) ||
        !text(option.label, 1000) || ids.has(option.id)) return null;
    ids.add(option.id);
    options.push({ id: option.id, label: option.label });
  }
  return { id: value.id, purpose: value.purpose as PublicInteraction['purpose'],
    selection: value.selection as PublicInteraction['selection'], prompt: value.prompt, options };
}

export function interactionResult(value: unknown, block: PublicInteraction): InteractionResult | null {
  if (!object(value) || !keys(value, ['id', 'correct', 'explanation', 'score', 'selectedIds']) ||
      value.id !== block.id || (value.correct !== undefined && typeof value.correct !== 'boolean') ||
      (value.explanation !== undefined && (typeof value.explanation !== 'string' || value.explanation.length > 8000)) ||
      !Array.isArray(value.selectedIds) || value.selectedIds.length < 1 ||
      (block.selection === 'single' && value.selectedIds.length !== 1)) return null;
  const allowed = new Set(block.options.map(option => option.id));
  const ids: string[] = [];
  for (const id of value.selectedIds) {
    if (typeof id !== 'string' || !allowed.has(id) || ids.includes(id)) return null;
    ids.push(id);
  }
  let score: InteractionResult['score'];
  if (value.score !== undefined) {
    if (!object(value.score) || !keys(value.score, ['correct', 'answered'])) return null;
    const { correct, answered } = value.score;
    if (!Number.isSafeInteger(correct) || !Number.isSafeInteger(answered) ||
        (correct as number) < 0 || (answered as number) < 1 || (correct as number) > (answered as number)) return null;
    score = { correct: correct as number, answered: answered as number };
  }
  return { id: block.id, selectedIds: ids, correct: value.correct as boolean | undefined,
    explanation: value.explanation as string | undefined, score };
}

export function chartSpec(source: string | unknown): ChartSpec | null {
  let value: unknown = source;
  if (typeof source === 'string') {
    if (source.length > 48_000) return null;
    try { value = JSON.parse(source); } catch { return null; }
  }
  if (!object(value) || !keys(value, ['type', 'title', 'labels', 'series']) ||
      !['bar', 'line', 'pie'].includes(String(value.type)) || !text(value.title, 200) ||
      !Array.isArray(value.labels) || value.labels.length < 1 || value.labels.length > 100 ||
      !value.labels.every(label => text(label, 160)) || !Array.isArray(value.series) ||
      value.series.length < 1 || value.series.length > 6 || (value.type === 'pie' && value.series.length !== 1)) return null;
  const series: ChartSpec['series'] = [];
  for (const item of value.series) {
    if (!object(item) || !keys(item, ['label', 'values']) || !text(item.label, 160) ||
        !Array.isArray(item.values) || item.values.length !== value.labels.length ||
        !item.values.every(number => typeof number === 'number' && Number.isFinite(number) && Math.abs(number) <= 1e12) ||
        (value.type === 'pie' && (item.values.some(number => number < 0) || !item.values.some(number => number > 0)))) return null;
    series.push({ label: item.label, values: [...item.values] as number[] });
  }
  return { type: value.type as ChartSpec['type'], title: value.title,
    labels: [...value.labels] as string[], series };
}

// Only plain flowcharts. Reject configuration and styling before Mermaid ever sees the text.
export function safeFlowchart(source: string): boolean {
  if (!source || source.length > 16_000 || source.split('\n').length > 180) return false;
  if (!/^\s*(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\s*(?:;|\r?\n|$)/.test(source)) return false;
  const withoutArrows = source.replace(/-->|-\.->|==>/g, '');
  if (/%%|[<>]|\{\s*["']?\w+["']?\s*:|@\{|:::|\$\$|[\\\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(withoutArrows)) return false;
  if (/\b(?:click|classDef|class|style|linkStyle|callback|href|init|initialize|layout|image|icon)\b/i.test(source)) return false;
  if (/(?:https?:|mailto:|data:|javascript:|file:|ftp:|url\s*\(|www\.|\/\/|&(?:#|lt;|gt;))/i.test(source)) return false;
  // Bound density as well as byte size: compact one-line graphs can be enormous.
  const edges = source.match(/-->|---|-\.->|==>|~~~|--/g) || [];
  const names = new Set(source.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || []);
  return edges.length <= 160 && names.size <= 220 && source.split(';').length <= 180;
}

export function safeLink(href: string): boolean {
  if (!href || href.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(href) || href.startsWith('//')) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href);
  if (scheme) {
    if (!['http', 'https', 'mailto'].includes(scheme[1].toLowerCase())) return false;
    if (scheme[1].toLowerCase() === 'mailto') return /^mailto:[^?]+(?:\?[^\r\n]*)?$/i.test(href);
    try { const url = new URL(href); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; }
    catch { return false; }
  }
  return !/^[^/?#]*:/.test(href);
}

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', textContent?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (textContent !== undefined) element.textContent = textContent;
  return element;
}
export function button(label: string): HTMLButtonElement {
  const element = node('button', 'rich-button', label);
  element.type = 'button';
  return element;
}
