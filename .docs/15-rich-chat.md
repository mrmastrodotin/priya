# 15 · Rich chat messages

Implemented 2026-11-16. Rich content belongs inside a response, not permanent feature tabs or homepage suggestions. The centered greeting, quiet composer, + upload and voice/send control remain unchanged.

## Supported content

- Markdown headings, paragraphs, lists, tables, quotes, links and inline code.
- Fenced code with local syntax highlighting for JavaScript, TypeScript, Python, JSON, shell, HTML/XML, CSS and SQL. Other languages remain readable plain code. Code is never executed.
- Completed replies provide Copy reply and Download .md. Code blocks have Copy code. Copy reads original source, not decorated DOM.
- Mermaid flowcharts, inline with source disclosure, Expand diagram and sanitized SVG download.
- Bar, line and pie charts from a validated data schema, with an accessible exact-data table.
- Requested single-answer or select-all quizzes: selectable controls inside a reply, server-held key, exact-set scoring and recorded submitted-answer count.
- Unscored preference selections: choices feed back into conversation. These are not authorizations for tool actions.

## Formats for the model

Flowcharts use a `mermaid` fenced block:

````markdown
```mermaid
flowchart LR
A[Upload lesson] --> B[Read context]
B --> C[Discuss lesson]
```
````

Only bounded plain flowcharts are supported. Configuration/style directives, clickable nodes, HTML labels and resource URLs are rejected. Invalid syntax remains readable source instead of becoming an executable element.

Charts use a `chart` fenced JSON block:

````markdown
```chart
{"type":"bar","title":"Provided session counts","labels":["Practice","Revision"],"series":[{"label":"Sessions","values":[3,2]}]}
```
````

Types: bar, line, pie. Maximum 100 labels and 6 series; pie has one series and nonnegative values. Each series length matches labels, values must be finite. App code—not model output—owns styling, callbacks and chart configuration. The example above is illustrative, not a claim about owner data. Ask for input data instead of inventing statistics.

Preference choices use a `choice` fenced JSON block:

````markdown
```choice
{"prompt":"Which explanation formats would you like?","selection":"multiple","options":["Examples","Diagrams","Practice"]}
```
````

The gateway validates this data and assigns an interaction ID. Raw fences alone cannot create trusted quiz keys or run tools.

## Quizzes and protocol

Request a quiz with explicit choice intent, such as “Give me a multiple-choice quiz on this lesson”, “Quiz me with options”, or “Give me a select-all quiz on network layers”. Ordinary `quiz me` remains a free-text quiz.

- Local Ollama structured output generates a question and a private zero-based answer key.
- `InteractionSession` validates the question/key and keeps state per connection. Keys never enter public question events, session history or downloadable replies.
- `interaction` event: `{id,purpose,selection,prompt,options:[{id,label}]}`.
- `interaction_answer`: interactionId + selectedIds. Known IDs, uniqueness and selection cardinality are checked; repeated identical submissions are idempotent and changing an already submitted answer is refused.
- `interaction_result`: selectedIds, feedback, and quiz-only correct/answered score.
- `interaction_next`: requests the next question after submission. A failed next generation keeps the answered question available for retry.
- `stop quiz`: code-produced score for selectable quizzes, not model-invented totals.
- Reset/reconnect invalidates old selections. New questions expire old selection controls without disabling earlier code-copy or diagram controls.

Correctness of generated questions/keys still depends on the local model and retrieved source quality. Deterministic scoring is not independent verification of the model's teaching content. Free-text quiz grading remains model-mediated.

## Rendering and local assets

Source: `apps/gateway/ui/`. Build: `npm run build:web` emits fixed `web/assets/rich.js`, `diagram.js`, `chart.js`, `rich.css`. All are served by explicit gateway routes; no CDN or external imports. Dependency downloads occur during installation only.

- Core: markdown-it, DOMPurify, registered highlight.js languages.
- Lazy diagram renderer: Mermaid flowchart-only bundle, strict mode plus narrow output-SVG sanitization.
- Lazy chart renderer: Chart.js with application-owned options and data-table fallback.
- Streaming stays safe text; `done.reply` reconciles canonical final Markdown before completed rendering. Tool markers are removed from public final content; continuation spacing is emitted once, not per token.
- Raw HTML, images/embeds and unsafe link schemes are blocked. Rendering a response never executes supplied scripts or fetches embedded remote media. Clicking a valid external link remains an explicit user action.
- Failed enhancements show source and retry/fallback. Failed clipboard access offers visible selected source for manual copying. Download object URLs and removed charts/dialogs are disposed.

## Tests and verification

- `npm run rich-test`: private-key/scoring/choice validation, sanitized Markdown, code/source copying, downloads, clipboard fallback, chart/diagram schemas, renderer retry/stale cleanup, actual Mermaid SVG/dialog/download, Chart.js no-canvas table fallback, existing UI protocol regression tests.
- `scripts/rich-chat-test.mjs`: 11/11 whole-chat fixtures pass with disk-loaded HTML/bundles and mocked WebSocket traffic: canonical replies, selections, feedback/next, reset, offline handling, copy controls and errors. Included in `npm run rich-test`.
- `npm run check:ui` and backend TypeScript compilation (passed before unrelated concurrent Gmail/WhatsApp additions; a later full-project check reported errors in those integration files, not the rich-message implementation).
- `scripts/quiz-model-probe.ts`: one question from a synthetic lesson via the installed local model, validated private key and scoring; no memory/database writes.
- Browser fixture: Markdown, highlighted code, flowchart SVG and chart canvas rendered; phone width 375px had no page overflow or remote image elements.
- Browser input/click automation was unreliable; some checks used actual DOM event invocation. Native clipboard/download handling and physical microphone/mobile keyboard are not implied to be tested by the fixture checks.

No personal memory was seeded or modified for these tests. The live app remains port 3000; fixture preview is port 4310.
