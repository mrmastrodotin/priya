import mermaid from 'mermaid';
import DOMPurify from 'dompurify';
import { button, node, safeFlowchart } from './rich-schema';
import type { EnhancementContext } from './rich-schema';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  htmlLabels: false,
  theme: 'dark',
  layout: 'dagre',
  suppressErrorRendering: true,
  maxTextSize: 16_000,
  maxEdges: 160,
  fontFamily: '"Segoe UI", system-ui, sans-serif',
  flowchart: { htmlLabels: false, useMaxWidth: true, nodeSpacing: 35, rankSpacing: 45 },
});
let sequence = 0;
// Mermaid uses shared configuration and DOM ids; serialize rendering across replies.
let queue: Promise<unknown> = Promise.resolve();

export function sanitizeSvg(source: string, id: string): SVGSVGElement {
  if (source.length > 800_000) throw new Error('Diagram output too large');
  const clean = DOMPurify.sanitize(source, {
    ALLOWED_TAGS: ['svg', 'g', 'defs', 'marker', 'path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line', 'text', 'tspan', 'title', 'desc'],
    ALLOWED_ATTR: ['id', 'class', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'rx', 'ry', 'r', 'd', 'points', 'transform', 'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'fill-opacity', 'stroke-opacity', 'marker-start', 'marker-mid', 'marker-end', 'markerWidth', 'markerHeight', 'refX', 'refY', 'orient', 'markerUnits', 'text-anchor', 'dominant-baseline', 'font-size'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    FORBID_TAGS: ['style', 'foreignObject', 'image', 'use', 'a', 'script', 'animate', 'set'],
    FORBID_ATTR: ['style', 'href', 'xlink:href'],
    RETURN_DOM_FRAGMENT: true,
  });
  const svg = clean.querySelector('svg') as SVGSVGElement | null;
  if (!svg || !svg.querySelector('path, rect, circle, polygon')) throw new Error('Empty diagram');
  const ids = new Map<string, string>();
  for (const element of [svg, ...svg.querySelectorAll('*')]) {
    if (element.id) {
      const previous = element.id;
      const replacement = `${id}-part-${ids.size}`;
      if (ids.has(previous)) { element.removeAttribute('id'); continue; }
      ids.set(previous, replacement);
      element.id = replacement;
    }
  }
  for (const element of [svg, ...svg.querySelectorAll('*')]) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name;
      const value = attribute.value;
      if (name === 'id') continue;
      if (name === 'class') {
        if (!/^[a-zA-Z0-9_ -]{0,200}$/.test(value)) element.removeAttribute(name);
      } else if (['fill', 'stroke'].includes(name)) {
        if (!/^(?:none|currentColor|transparent|#[a-fA-F0-9]{3,8}|[a-zA-Z]{1,24})$/.test(value)) element.removeAttribute(name);
      } else if (name.startsWith('marker-')) {
        const reference = /^url\(#([a-zA-Z0-9_.:-]+)\)$/.exec(value);
        const replacement = reference && ids.get(reference[1]);
        if (replacement) element.setAttribute(name, `url(#${replacement})`);
        else element.removeAttribute(name);
      } else if (name === 'transform') {
        if (!/^(?:(?:translate|rotate|scale|matrix|skewX|skewY)\([\d+eE.,\s-]+\)\s*)+$/.test(value)) element.removeAttribute(name);
      } else if (name === 'd') {
        if (!/^[MmLlHhVvCcSsQqTtAaZz\d+eE.,\s-]+$/.test(value)) element.removeAttribute(name);
      } else if (['viewBox', 'points', 'stroke-dasharray'].includes(name)) {
        if (!/^[\d+eE.,\s-]+$/.test(value)) element.removeAttribute(name);
      } else if (['stroke-linecap', 'stroke-linejoin', 'orient', 'markerUnits', 'text-anchor', 'dominant-baseline'].includes(name)) {
        if (!/^[a-zA-Z-]+$/.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value)) element.removeAttribute(name);
      } else if (!/^-?\d+(?:\.\d+)?(?:px|%)?$/.test(value)) element.removeAttribute(name);
    }
  }
  // App-owned paints replace every Mermaid stylesheet and all inline styles.
  const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
  const scope = `#${id}-svg`;
  style.textContent = `${scope}{font-family:"Segoe UI",system-ui,sans-serif;font-size:16px;background:#101413;color:#e9efec}${scope} text,${scope} tspan{fill:#e9efec}${scope} .node rect,${scope} .node circle,${scope} .node ellipse,${scope} .node polygon,${scope} .node path{fill:#151a19;stroke:#93a19a;stroke-width:1.5px}${scope} .edgePath path,${scope} .flowchart-link{stroke:#93a19a;fill:none;stroke-width:1.5px}${scope} .edgeLabel rect,${scope} .labelBkg{fill:#101413}${scope} .cluster rect{fill:#101413;stroke:#2b3432}${scope} .marker,${scope} .arrowheadPath,${scope} marker path{fill:#93a19a;stroke:#93a19a}`;
  svg.id = `${id}-svg`;
  svg.prepend(style);
  svg.removeAttribute('width');
  svg.removeAttribute('height');
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Flowchart diagram. Source text is available below.');
  return svg;
}

function render(host: HTMLElement, source: string, context: EnhancementContext): Promise<void> {
  if (!safeFlowchart(source)) return Promise.reject(new Error('Unsupported flowchart'));
  const run = async () => {
    if (!context.alive() || !host.isConnected) return;
    const id = `priya-flow-${++sequence}`;
    // Render in a provided staging node; failures cannot inject an error UI elsewhere.
    const staging = node('div', 'rich-diagram-staging');
    staging.setAttribute('aria-hidden', 'true');
    document.body.append(staging);
    context.onDispose(() => staging.remove());
    let sourceSvg: string;
    try {
      const rendered = await mermaid.render(id, source, staging);
      sourceSvg = rendered.svg;
    } finally { staging.remove(); }
    if (!context.alive() || !host.isConnected) return;
    const svg = sanitizeSvg(sourceSvg, id);
    const figure = node('figure', 'rich-diagram');
    const viewport = node('div', 'rich-diagram-viewport');
    viewport.tabIndex = 0;
    viewport.setAttribute('aria-label', 'Flowchart, horizontally scrollable');
    viewport.append(svg);
    const tools = node('div', 'rich-toolbar');
    const expand = button('Expand diagram');
    const save = button('Download SVG');
    const status = node('span', 'rich-status');
    status.setAttribute('role', 'status');
    tools.append(expand, save, status);
    figure.append(viewport, tools);
    host.replaceChildren(figure);
    save.addEventListener('click', () => {
      if (!context.alive()) return;
      const output = new XMLSerializer().serializeToString(svg);
      context.download(output, 'priya-diagram.svg', 'image/svg+xml;charset=utf-8', status);
    });
    let dialog: HTMLDialogElement | undefined;
    const closeDialog = () => {
      if (!dialog) return;
      const current = dialog;
      dialog = undefined;
      if (current.open) current.close();
      current.remove();
      if (context.alive() && expand.isConnected) expand.focus();
    };
    context.onDispose(closeDialog);
    expand.addEventListener('click', () => {
      if (!context.alive() || dialog) return;
      const current = node('dialog', 'rich-diagram-dialog');
      if (typeof current.showModal !== 'function') {
        status.textContent = 'Expanded view is unavailable. Download the SVG instead.';
        return;
      }
      dialog = current;
      const titleId = `${id}-dialog-title`;
      const header = node('div', 'rich-toolbar');
      const title = node('h2', '', 'Diagram');
      title.id = titleId;
      const close = button('Close diagram');
      header.append(title, close);
      current.setAttribute('aria-labelledby', titleId);
      const body = node('div', 'rich-diagram-viewport rich-diagram-viewport--expanded');
      body.tabIndex = 0;
      body.setAttribute('aria-label', 'Expanded flowchart, horizontally scrollable');
      // Re-sanitize and re-namespace references so inline and dialog ids never collide.
      body.append(sanitizeSvg(sourceSvg, `${id}-expanded`));
      current.append(header, body);
      document.body.append(current);
      close.addEventListener('click', closeDialog);
      current.addEventListener('cancel', event => { event.preventDefault(); closeDialog(); });
      current.addEventListener('close', closeDialog);
      current.addEventListener('click', event => { if (event.target === current) {
        const rect = current.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeDialog();
      } });
      try { current.showModal(); close.focus(); }
      catch { closeDialog(); status.textContent = 'Cannot expand this diagram. Download the SVG instead.'; }
    });
  };
  const task = queue.then(run, run);
  queue = task.catch(() => undefined);
  return task;
}
window.Priya = window.Priya || {};
window.Priya.RichDiagram = { render };
