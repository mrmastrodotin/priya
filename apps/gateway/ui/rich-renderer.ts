import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import json from 'highlight.js/lib/languages/json';
import python from 'highlight.js/lib/languages/python';
import bash from 'highlight.js/lib/languages/bash';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import sql from 'highlight.js/lib/languages/sql';
import { button, chartSpec, interactionResult, node, publicInteraction, safeFlowchart, safeLink } from './rich-schema';
import type { ChartAPI, ChartSpec, DiagramAPI, EnhancementContext, InteractionResult, PublicInteraction, RichHooks } from './rich-schema';

for (const [name, language] of Object.entries({ javascript, typescript, json, python, bash, xml, css, sql })) {
  hljs.registerLanguage(name, language);
}
const languages: Record<string, string> = { js: 'javascript', ts: 'typescript', py: 'python', sh: 'bash', shell: 'bash', html: 'xml', svg: 'xml' };
const markdown = new MarkdownIt({ html: false, linkify: false, typographer: false, breaks: false });
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(`[Image omitted${tokens[index].content ? ': ' + tokens[index].content : ''}]`);

interface Fence { source: string; language: string }
interface RenderEnvironment { fences: Fence[]; [key: string]: unknown; [key: symbol]: unknown }
markdown.renderer.rules.fence = (tokens, index, _options, environment) => {
  const renderEnvironment = environment as RenderEnvironment;
  const token = tokens[index];
  const language = token.info.trim().split(/\s+/, 1)[0].toLowerCase().slice(0, 32);
  const key = renderEnvironment.fences.push({ source: token.content, language }) - 1;
  return `<div data-rich-fence="${key}"></div>`;
};

markdown.renderer.rules.code_block = (tokens, index, _options, environment) => {
  const renderEnvironment = environment as RenderEnvironment;
  const key = renderEnvironment.fences.push({ source: tokens[index].content, language: '' }) - 1;
  return `<div data-rich-fence="${key}"></div>`;
};

const markdownAllowlist = {
  ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 's', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'span', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'div'],
  ALLOWED_ATTR: ['href', 'title', 'class', 'start', 'data-rich-fence'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  FORBID_TAGS: ['img', 'svg', 'math', 'script', 'style', 'iframe', 'object', 'embed', 'form', 'input'],
};

interface RootState {
  root: HTMLElement;
  hooks: RichHooks;
  active: boolean;
  seenConnected: boolean;
  cleanups: Set<() => void>;
  interactions: Set<InteractionUI>;
}
interface InteractionUI {
  state: RootState;
  block: PublicInteraction;
  element: HTMLElement;
  inputs: HTMLInputElement[];
  submit: HTMLButtonElement;
  next: HTMLButtonElement;
  feedback: HTMLElement;
  help: HTMLElement;
  result?: InteractionResult;
  pending: boolean;
  nextPending: boolean;
  valid: boolean;
  sync: () => void;
}
const roots = new Map<HTMLElement, RootState>();
const interactions = new Map<string, InteractionUI>();
let sequence = 0;
let removalObserver: MutationObserver | null = null;

function alive(state: RootState): boolean {
  return state.active && roots.get(state.root) === state && state.root.isConnected;
}
function onDispose(state: RootState, cleanup: () => void): void {
  if (!state.active) { cleanup(); return; }
  state.cleanups.add(cleanup);
}
function stop(state: RootState): void {
  state.active = false;
  for (const ui of state.interactions) {
    ui.valid = false;
    if (interactions.get(ui.block.id) === ui) interactions.delete(ui.block.id);
    ui.sync();
  }
  for (const cleanup of state.cleanups) {
    try { cleanup(); } catch { /* A cleanup failure must not retain other resources. */ }
  }
  state.cleanups.clear();
}
function watchRoots(): void {
  if (removalObserver || !document.documentElement) return;
  removalObserver = new MutationObserver(() => {
    for (const state of roots.values()) {
      if (state.root.isConnected) state.seenConnected = true;
      else if (state.seenConnected) dispose(state.root);
    }
    if (!roots.size) { removalObserver?.disconnect(); removalObserver = null; }
  });
  removalObserver.observe(document.documentElement, { childList: true, subtree: true });
}
function stateFor(root: HTMLElement, hooks?: RichHooks): RootState {
  let state = roots.get(root);
  if (!state) {
    state = { root, hooks: hooks || {}, active: true, seenConnected: root.isConnected,
      cleanups: new Set(), interactions: new Set() };
    roots.set(root, state);
    root.classList.add('rich-content');
    watchRoots();
  } else if (hooks) state.hooks = hooks;
  return state;
}

function dispose(root: HTMLElement): void {
  for (const state of [...roots.values()]) {
    if (state.root === root || root.contains(state.root)) {
      stop(state);
      roots.delete(state.root);
      state.interactions.clear();
    }
  }
  if (!roots.size) { removalObserver?.disconnect(); removalObserver = null; }
}
function invalidate(root?: HTMLElement): void {
  for (const state of [...roots.values()]) {
    if (!root || state.root === root || root.contains(state.root)) {
      stop(state);
      for (const control of state.root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')) control.disabled = true;
    }
  }
}

function statusNode(): HTMLElement {
  const status = node('span', 'rich-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  return status;
}
function manualCopy(state: RootState, parent: HTMLElement, source: string, status: HTMLElement): void {
  if (!alive(state)) return;
  parent.querySelector('.rich-copy-fallback')?.remove();
  const box = node('div', 'rich-copy-fallback');
  const id = `rich-copy-${++sequence}`;
  const label = node('label', '', 'Select this text and copy it manually.');
  label.htmlFor = id;
  const field = node('textarea');
  field.id = id;
  field.readOnly = true;
  field.value = source;
  field.rows = Math.min(8, Math.max(3, source.split('\n').length));
  const close = button('Close copy text');
  close.addEventListener('click', () => { box.remove(); });
  box.append(label, field, close);
  parent.append(box);
  status.textContent = 'Clipboard unavailable. Text selected below; use your copy shortcut.';
  field.focus();
  field.select();
}
function copyControl(state: RootState, label: string, source: string, parent: HTMLElement, status: HTMLElement): HTMLButtonElement {
  const control = button(label);
  control.addEventListener('click', async () => {
    if (!alive(state)) return;
    control.disabled = true;
    status.textContent = '';
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(source);
      if (alive(state)) status.textContent = 'Copied to clipboard.';
    } catch { manualCopy(state, parent, source, status); }
    finally { if (alive(state)) control.disabled = false; }
  });
  return control;
}
function download(state: RootState, source: string, filename: string, mime: string, status: HTMLElement): void {
  if (!alive(state)) return;
  let url: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (url) URL.revokeObjectURL(url);
    state.cleanups.delete(cleanup);
  };
  try {
    url = URL.createObjectURL(new Blob([source], { type: mime }));
    onDispose(state, cleanup);
    const link = node('a');
    link.href = url;
    link.download = filename;
    link.hidden = true;
    state.root.append(link);
    link.click();
    link.remove();
    status.textContent = 'Download started.';
    timer = setTimeout(cleanup, 1000);
  } catch {
    cleanup();
    status.textContent = 'Download unavailable. Use Copy instead.';
  }
}
function contextFor(state: RootState): EnhancementContext {
  return { alive: () => alive(state), onDispose: cleanup => onDispose(state, cleanup),
    download: (source, name, mime, status) => download(state, source, name, mime, status) };
}
function changed(host: HTMLElement): void {
  host.dispatchEvent(new CustomEvent('priya:rich-layout', { bubbles: true }));
}

const bundleLoads = new Map<string, Promise<DiagramAPI | ChartAPI>>();
function loadBundle(kind: 'diagram' | 'chart'): Promise<DiagramAPI | ChartAPI> {
  const current = kind === 'diagram' ? window.Priya.RichDiagram : window.Priya.RichChart;
  if (current) return Promise.resolve(current);
  const cached = bundleLoads.get(kind);
  if (cached) return cached;
  const promise = new Promise<DiagramAPI | ChartAPI>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `/assets/${kind}.js`;
    script.async = true;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      script.onload = null;
      script.onerror = null;
      const api = kind === 'diagram' ? window.Priya.RichDiagram : window.Priya.RichChart;
      if (error || !api) { script.remove(); reject(error || new Error('Renderer not available')); }
      else resolve(api);
    };
    const timeout = setTimeout(() => finish(new Error('Renderer load timed out')), 12_000);
    script.onload = () => finish();
    script.onerror = () => finish(new Error('Renderer unavailable offline'));
    document.head.append(script);
  });
  bundleLoads.set(kind, promise);
  void promise.catch(() => { if (bundleLoads.get(kind) === promise) bundleLoads.delete(kind); });
  return promise;
}

function sourceBlock(state: RootState, fence: Fence): HTMLElement {
  const panel = node('div', 'rich-code-block');
  const toolbar = node('div', 'rich-toolbar');
  const status = statusNode();
  const language = languages[fence.language] || fence.language;
  const title = node('span', 'rich-code-language', fence.language || 'code');
  toolbar.append(title, copyControl(state, 'Copy code', fence.source, panel, status), status);
  const pre = node('pre');
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', `${fence.language || 'Code'} source, horizontally scrollable`);
  const code = node('code');
  if (fence.source.length <= 32_000 && hljs.getLanguage(language)) {
    try {
      code.innerHTML = DOMPurify.sanitize(hljs.highlight(fence.source, { language, ignoreIllegals: true }).value,
        { ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false });
      for (const span of code.querySelectorAll('span')) {
        if (!/^(?:hljs-[a-z0-9_-]+|[a-z0-9_-]+)(?: (?:hljs-[a-z0-9_-]+|[a-z0-9_-]+))*$/i.test(span.className)) span.removeAttribute('class');
      }
    } catch { code.textContent = fence.source; }
  } else code.textContent = fence.source;
  pre.append(code);
  panel.append(toolbar, pre);
  return panel;
}
function enhance(state: RootState, fence: Fence, kind: 'diagram' | 'chart', spec?: ChartSpec): HTMLElement {
  const wrapper = node('div', 'rich-enhancement');
  const preview = node('div', 'rich-preview');
  const tools = node('div', 'rich-toolbar');
  const status = statusNode();
  const retry = button(`Retry ${kind}`);
  retry.hidden = true;
  tools.append(status, retry);
  const details = node('details', 'rich-source');
  details.append(node('summary', '', `${kind === 'diagram' ? 'Diagram' : 'Chart'} source`), sourceBlock(state, fence));
  wrapper.append(tools, preview, details);
  let pending = false;
  const run = async () => {
    if (!alive(state) || pending) return;
    pending = true;
    retry.hidden = true;
    status.textContent = `Loading ${kind}…`;
    try {
      const renderer = await loadBundle(kind);
      if (!alive(state) || !wrapper.isConnected) return;
      if (kind === 'diagram') await (renderer as DiagramAPI).render(preview, fence.source, contextFor(state));
      else (renderer as ChartAPI).render(preview, spec!, contextFor(state));
      if (!alive(state) || !wrapper.isConnected) return;
      status.textContent = '';
      details.open = false;
      changed(wrapper);
    } catch {
      if (!alive(state) || !wrapper.isConnected) return;
      preview.replaceChildren();
      status.textContent = `${kind === 'diagram' ? 'Diagram' : 'Chart'} unavailable. Source is still readable; retry when connected.`;
      details.open = true;
      retry.hidden = false;
      changed(wrapper);
    } finally { pending = false; }
  };
  retry.addEventListener('click', () => { void run(); });
  queueMicrotask(() => { void run(); });
  return wrapper;
}

function render(container: HTMLElement, rawMarkdown: string, hooks?: RichHooks): void {
  dispose(container);
  container.replaceChildren();
  const state = stateFor(container, hooks);
  const content = node('div', 'rich-markdown');
  const environment: RenderEnvironment = { fences: [] };
  // Preserve oversized replies, but skip parsing pathological inputs.
  if (rawMarkdown.length > 300_000) {
    content.classList.add('rich-plain');
    content.textContent = rawMarkdown;
  } else {
    try { content.innerHTML = DOMPurify.sanitize(markdown.render(rawMarkdown, environment), markdownAllowlist); }
    catch { content.textContent = rawMarkdown; content.classList.add('rich-plain'); }
  }
  for (const link of content.querySelectorAll('a')) {
    const href = link.getAttribute('href') || '';
    if (!safeLink(href)) link.removeAttribute('href');
    else link.setAttribute('rel', 'noreferrer noopener');
    link.removeAttribute('target');
  }
  for (const table of content.querySelectorAll('table')) {
    for (const header of table.querySelectorAll('thead th')) header.setAttribute('scope', 'col');
    const scroll = node('div', 'rich-table-scroll');
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Table, horizontally scrollable');
    table.replaceWith(scroll);
    scroll.append(table);
  }
  for (const placeholder of content.querySelectorAll<HTMLElement>('[data-rich-fence]')) {
    const fence = environment.fences[Number(placeholder.dataset.richFence)];
    if (!fence) { placeholder.remove(); continue; }
    const spec = fence.language === 'chart' ? chartSpec(fence.source) : null;
    const panel = spec ? enhance(state, fence, 'chart', spec) :
      fence.language === 'mermaid' && safeFlowchart(fence.source) ? enhance(state, fence, 'diagram') : sourceBlock(state, fence);
    placeholder.replaceWith(panel);
  }
  const tools = node('div', 'rich-toolbar rich-reply-tools');
  const status = statusNode();
  const save = button('Download .md');
  save.addEventListener('click', () => download(state, rawMarkdown, 'priya-reply.md', 'text/markdown;charset=utf-8', status));
  tools.append(copyControl(state, 'Copy reply', rawMarkdown, container, status), save, status);
  container.append(content, tools);
}

function isBusy(ui: InteractionUI): boolean {
  try { return Boolean(ui.state.hooks.isBusy?.()); } catch { return true; }
}
function addInteraction(container: HTMLElement, input: unknown, hooks?: RichHooks): boolean {
  const block = publicInteraction(input);
  if (!block || interactions.has(block.id)) return false;
  const state = stateFor(container, hooks);
  if (!state.active) return false;
  const element = node('section', 'rich-interaction');
  const fieldset = node('fieldset');
  const legend = node('legend', '', block.prompt);
  const uid = `rich-interaction-${++sequence}`;
  const help = node('p', 'rich-interaction-help', block.selection === 'multiple' ? 'Select all that apply.' : 'Select one option.');
  help.id = `${uid}-help`;
  fieldset.setAttribute('aria-describedby', help.id);
  fieldset.append(legend, help);
  const inputs: HTMLInputElement[] = [];
  for (const [index, option] of block.options.entries()) {
    const label = node('label', 'rich-option');
    const control = node('input');
    control.type = block.selection === 'multiple' ? 'checkbox' : 'radio';
    control.name = uid;
    control.id = `${uid}-${index}`;
    control.value = option.id;
    inputs.push(control);
    label.append(control, node('span', '', option.label));
    fieldset.append(label);
  }
  const tools = node('div', 'rich-toolbar');
  const submit = button(block.purpose === 'quiz' ? 'Check answer' : 'Submit choice');
  const next = button('Next question');
  next.hidden = true;
  const feedback = node('div', 'rich-interaction-result');
  feedback.id = `${uid}-result`;
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');
  tools.append(submit, next);
  element.append(fieldset, tools, feedback);
  const ui: InteractionUI = { state, block, element, inputs, submit, next, feedback, help,
    pending: false, nextPending: false, valid: true,
    sync: () => {
      const locked = !ui.valid || !state.active || ui.pending || Boolean(ui.result);
      for (const control of inputs) control.disabled = locked || isBusy(ui) || !state.hooks.submit;
      submit.disabled = locked || isBusy(ui) || !inputs.some(control => control.checked) || !state.hooks.submit;
      next.hidden = block.purpose !== 'quiz' || !ui.result || !state.hooks.next;
      next.disabled = !ui.valid || !state.active || ui.nextPending || isBusy(ui);
      element.setAttribute('aria-busy', String(ui.pending || ui.nextPending));
      if (!ui.valid || !state.active) { submit.disabled = true; next.disabled = true; help.textContent = 'This question is no longer active.'; }
      else if (!state.hooks.submit) help.textContent = 'Selection is unavailable for this message.';
    } };
  for (const control of inputs) control.addEventListener('change', () => ui.sync());
  submit.addEventListener('click', async () => {
    if (!alive(state) || !ui.valid || ui.pending || ui.result || isBusy(ui) || !state.hooks.submit) { ui.sync(); return; }
    const selected = inputs.filter(control => control.checked).map(control => control.value);
    if (!selected.length) { feedback.textContent = 'Choose an option first.'; return; }
    ui.pending = true;
    feedback.textContent = block.purpose === 'quiz' ? 'Checking answer…' : 'Submitting choice…';
    ui.sync();
    try { await state.hooks.submit(block.id, selected); }
    catch {
      if (!alive(state) || !ui.valid || ui.result) return;
      ui.pending = false;
      feedback.textContent = 'Could not submit. Your selection is kept; try again.';
      ui.sync();
    }
  });
  next.addEventListener('click', async () => {
    if (!alive(state) || !ui.valid || !ui.result || ui.nextPending || isBusy(ui) || !state.hooks.next) { ui.sync(); return; }
    ui.nextPending = true;
    ui.sync();
    try { await state.hooks.next(block.id); }
    catch {
      if (!alive(state) || !ui.valid) return;
      ui.nextPending = false;
      feedback.append(node('p', '', 'Could not request the next question. Try again.'));
      ui.sync();
    }
  });
  state.interactions.add(ui);
  interactions.set(block.id, ui);
  container.append(element);
  ui.sync();
  return true;
}
function setResult(interactionId: string, input: unknown): boolean {
  const ui = interactions.get(interactionId);
  if (!ui || !ui.valid || !alive(ui.state) || ui.result) return false;
  const result = interactionResult(input, ui.block);
  if (!result) return false;
  ui.result = result;
  ui.pending = false;
  for (const control of ui.inputs) control.checked = result.selectedIds.includes(control.value);
  const heading = result.correct === undefined ? 'Choice submitted.' : result.correct ? 'Correct.' : 'Not quite.';
  ui.feedback.replaceChildren(node('p', 'rich-result-heading', heading));
  if (result.explanation) ui.feedback.append(node('p', '', result.explanation));
  if (result.score) ui.feedback.append(node('p', 'rich-score', `Score: ${result.score.correct} correct of ${result.score.answered} answered.`));
  ui.element.dataset.result = result.correct === undefined ? 'submitted' : result.correct ? 'correct' : 'incorrect';
  ui.sync();
  changed(ui.element);
  return true;
}

function setError(interactionId: string, message = 'Could not submit. Try again.'): boolean {
  const ui = interactions.get(interactionId);
  if (!ui || !ui.valid || !alive(ui.state) || (!ui.pending && !ui.nextPending)) return false;
  ui.pending = false;
  ui.nextPending = false;
  const text = typeof message === 'string' ? message.slice(0, 1000) : 'Could not submit. Try again.';
  if (ui.result) ui.feedback.append(node('p', '', text));
  else ui.feedback.textContent = text;
  ui.sync();
  return true;
}
function expireInteractions(root?: HTMLElement): void {
  for (const state of roots.values()) {
    if (!root || state.root === root || root.contains(state.root)) {
      for (const ui of state.interactions) {
        ui.valid = false;
        if (interactions.get(ui.block.id) === ui) interactions.delete(ui.block.id);
        ui.sync();
      }
    }
  }
}
function refreshControls(): void {
  for (const state of roots.values()) for (const ui of state.interactions) ui.sync();
}
window.Priya = window.Priya || {};
window.Priya.Rich = { render, addInteraction, setResult, setError, refreshControls, expireInteractions, invalidate, dispose };
