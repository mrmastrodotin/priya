// Full-web fixtures only: trusted project HTML/assets, no server, DB, models or network.
// Prerequisite: npm run build:web. This test never rebuilds or modifies web assets.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import jsdom from 'jsdom';

const { JSDOM, requestInterceptor, VirtualConsole } = jsdom;

const web = new URL('../../../web/', import.meta.url);
const origin = 'https://rich-chat-fixture.invalid';
const html = await fs.readFile(new URL('index.html', web), 'utf8');
const assetNames = ['app.js', 'app.css', 'assets/rich.js', 'assets/rich.css'];
const assets = new Map(await Promise.all(assetNames.map(async name => {
  try { return [`/${name}`, await fs.readFile(new URL(name, web))]; }
  catch (error) {
    throw new Error(`Cannot read project web asset ${name}; run npm run build:web first.`, { cause: error });
  }
})));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const code = 'const fixture = "<safe>";\nconsole.log(fixture);\n';
const markdownParts = [
  '# Fixture res', 'ponse\n\nA *', '*bold', '** reply with `inline', ' code`.\n\n',
  '- First item\n- Second item\n\n`', '``java', 'script\nconst fixture = "<',
  'safe>";\nconsole.', 'log(fixture);\n`', '``\n',
];
const markdown = markdownParts.join('');
const quiz = {
  id: 'fixture-quiz', purpose: 'quiz', selection: 'single', prompt: 'Which value is 2 + 2?',
  options: [{ id: 'three', label: '3' }, { id: 'four', label: '4' }, { id: 'five', label: '5' }],
};
const choice = {
  id: 'fixture-choice', purpose: 'choice', selection: 'multiple', prompt: 'Select fixture formats.',
  options: [{ id: 'code', label: 'Code' }, { id: 'text', label: 'Text' }, { id: 'table', label: 'Table' }],
};

async function fixture(t) {
  const resourceRequests = [], healthRequests = [], unexpected = [], errors = [];
  const sockets = [], requests = [], copied = [], downloads = [], revoked = [];
  const diskResources = requestInterceptor(request => {
    resourceRequests.push(request.url);
    const target = new URL(request.url);
    const bytes = target.origin === origin && !target.search && assets.get(target.pathname);
    if (bytes) return new Response(bytes, {
      headers: { 'Content-Type': target.pathname.endsWith('.css') ? 'text/css' : 'application/javascript' },
    });
    // Never pass through: unexpected lazy assets cannot reach a network dispatcher.
    unexpected.push(`resource ${request.url}`);
    throw new Error('Only allowlisted project assets may load in this fixture.');
  });
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  virtualConsole.on('error', (...args) => errors.push(args.map(String).join(' ')));
  const dom = new JSDOM(html, {
    url: `${origin}/`, resources: { interceptors: [diskResources], dispatcher: {
      dispatch() {
        unexpected.push('network dispatcher');
        throw new Error('Network dispatch is forbidden in this fixture.');
      },
    } }, virtualConsole,
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(w) {
      w.addEventListener('error', event => errors.push(event.error?.stack || event.message));
      w.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
      w.fetch = async (url, options = {}) => {
        const target = new URL(String(url), origin);
        if (target.origin !== origin || target.pathname !== '/api/health' || target.search ||
            (options.method && options.method !== 'GET')) {
          unexpected.push(`fetch ${url}`);
          throw new Error('Only fixture health requests are allowed.');
        }
        healthRequests.push(target.pathname);
        return { ok: true, status: 200, json: async () => ({ ok: true, ollama: 'up', voice: 'up', model: 'fixture-only' }) };
      };
      const forbidden = name => () => {
        unexpected.push(name);
        throw new Error(`${name} is not used by chat fixtures.`);
      };
      w.XMLHttpRequest = forbidden('XMLHttpRequest');
      w.Audio = forbidden('audio playback');
      w.HTMLCanvasElement.prototype.getContext = forbidden('canvas');
      Object.defineProperty(w.navigator, 'mediaDevices', {
        configurable: true, value: { getUserMedia: forbidden('microphone') },
      });
      Object.defineProperty(w.navigator, 'clipboard', {
        configurable: true, value: { writeText: async text => { copied.push(text); } },
      });
      w.HTMLElement.prototype.scrollTo = function ({ top = 0 } = {}) { this.scrollTop = top; };
      w.URL.createObjectURL = blob => {
        const url = `blob:${origin}/fixture-${downloads.length + 1}`;
        downloads.push({ url, blob });
        return url;
      };
      w.URL.revokeObjectURL = url => revoked.push(url);
      w.HTMLAnchorElement.prototype.click = function () {
        assert.ok(this.download, 'fixtures do not navigate anchors');
        const item = downloads.find(download => download.url === this.href);
        assert.ok(item, 'download refers to a fixture object URL');
        item.name = this.download;
      };
      class MockWebSocket extends w.EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor(url) {
          super();
          assert.equal(url, origin.replace('https:', 'wss:'));
          this.url = url;
          this.readyState = MockWebSocket.CONNECTING;
          sockets.push(this);
        }
        emit(name, event) {
          this[`on${name}`]?.(event);
          this.dispatchEvent(event);
        }
        open() {
          assert.equal(this.readyState, MockWebSocket.CONNECTING);
          this.readyState = MockWebSocket.OPEN;
          this.emit('open', new w.Event('open'));
        }
        send(raw) {
          assert.equal(this.readyState, MockWebSocket.OPEN, 'no sends on a closed socket');
          requests.push(JSON.parse(raw));
        }
        receive(message) {
          assert.equal(this.readyState, MockWebSocket.OPEN);
          this.emit('message', new w.MessageEvent('message', { data: JSON.stringify(message) }));
        }
        fail() { this.emit('error', new w.Event('error')); }
        close() {
          if (this.readyState === MockWebSocket.CLOSED) return;
          this.readyState = MockWebSocket.CLOSED;
          this.emit('close', new w.CloseEvent('close', { code: 1006, reason: 'Fixture offline' }));
        }
      }
      w.WebSocket = MockWebSocket;
    },
  });
  const w = dom.window, document = w.document;
  // Also runs if setup/assertions fail, so polling/reconnect/toast timers cannot linger.
  t.after(() => {
    try {
      assert.deepEqual(unexpected, [], 'no network, lazy visual renderer, canvas, microphone or audio access');
      assert.deepEqual(errors, [], 'no browser runtime errors');
      assert.deepEqual(resourceRequests.slice().sort(), assetNames.map(name => `${origin}/${name}`).sort(),
        'the real HTML loaded each expected disk asset, and no others');
      assert.ok(healthRequests.length >= 1, 'the shared app helper fetched mocked health');
    } finally { w.close(); }
  });
  if (document.readyState !== 'complete') {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Fixture HTML did not finish loading.')), 5000);
      w.addEventListener('load', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
  await tick();
  assert.ok(w.Priya?.Rich, 'the built rich bundle executed');
  assert.equal(sockets.length, 1, 'inline chat controller connected through the mock');
  const $ = selector => {
    const node = document.querySelector(selector);
    assert.ok(node, `Missing ${selector}`);
    return node;
  };
  const button = (root, label) => {
    const node = [...root.querySelectorAll('button')].find(item => item.textContent === label);
    assert.ok(node, `Missing button ${label}`);
    return node;
  };
  const socket = sockets[0], input = $('#input'), action = $('#action'), thread = $('#thread');
  const receive = message => socket.receive(message);
  const draft = text => { input.value = text; input.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const activate = method => {
    if (method === 'form') $('#composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    else if (method === 'enter') input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    else action.click();
  };
  const send = (text, method = 'action') => {
    const count = requests.length;
    draft(text); activate(method);
    assert.equal(requests.length, count + 1, 'one request from the public composer control');
    assert.deepEqual(requests.at(-1), { type: 'chat', text: text.trim() });
    assert.equal(input.value, '');
    assert.equal(input.getAttribute('aria-busy'), 'true');
    assert.equal(action.disabled, true);
    assert.equal($('#attachButton').disabled, true);
  };
  const idle = () => {
    assert.equal(input.getAttribute('aria-busy'), 'false');
    assert.equal(action.disabled, false);
    assert.equal($('#attachButton').disabled, false);
    assert.equal(thread.querySelector('.typing'), null);
  };
  const copy = async (root, label, source) => {
    const control = button(root, label), count = copied.length;
    assert.equal(control.disabled, false, `${label} remains enabled`);
    control.click();
    await tick();
    assert.equal(copied.length, count + 1, `${label} handler remains alive`);
    assert.equal(copied.at(-1), source);
    assert.equal(control.disabled, false, `${label} unlocks after clipboard completion`);
  };
  const reply = (source = markdown) => {
    send('Rich reply fixture');
    receive({ type: 'start' }); receive({ type: 'delta', text: source });
    receive({ type: 'done', reply: source }); idle();
    return thread.querySelector('.message--priya:last-child');
  };
  const interaction = (block = quiz, source) => {
    send('Public interaction fixture');
    receive({ type: 'interaction', interaction: block });
    receive(source === undefined ? { type: 'done' } : { type: 'done', reply: source });
    idle();
    const sections = thread.querySelectorAll('.rich-interaction');
    return sections[sections.length - 1];
  };
  return { w, document, $, button, socket, requests, copied, downloads, revoked, input, action, thread,
    receive, draft, activate, send, idle, copy, reply, interaction, open: async () => { socket.open(); await tick(); } };
}

function centered(f) {
  const shell = f.$('.chat-shell'), welcome = f.$('#welcome'), dock = f.$('.composer-dock');
  assert.ok(shell.classList.contains('is-empty'));
  // jsdom has no layout engine: assert the actual centered-grid CSS, not pixel geometry.
  assert.equal(f.w.getComputedStyle(shell).display, 'grid');
  assert.equal(f.w.getComputedStyle(shell).gridTemplateRows, 'auto minmax(16px, 1fr) auto auto minmax(16px, 1fr)');
  assert.equal(f.w.getComputedStyle(f.$('.conversation')).gridRow, '3');
  assert.equal(f.w.getComputedStyle(dock).gridRow, '4');
  assert.equal(f.w.getComputedStyle(welcome).textAlign, 'center');
  assert.equal(welcome.querySelector('h1').textContent, 'Hello, I’m Priya.');
  assert.ok(dock.contains(f.$('#composer')));
  assert.equal(f.thread.children.length, 1);
  assert.equal(f.document.querySelector('[data-say], #newChat'), null);
  assert.equal(f.$('#jump').hidden, true);
}

function select(f, section, value) {
  const control = section.querySelector(`input[value="${value}"]`);
  assert.ok(control);
  assert.equal(control.disabled, false);
  control.labels[0].click();
  return control;
}

function allDisabled(root) {
  const controls = [...root.querySelectorAll('button,input')];
  assert.ok(controls.length > 0);
  assert.ok(controls.every(control => control.disabled), 'all stale/offline controls are disabled');
}

test('fresh disk-loaded UI is centered, minimal, and changes microphone to send on typing', async t => {
  const f = await fixture(t);
  centered(f);
  assert.equal(f.action.disabled, true, 'not connected yet');
  assert.equal(f.action.getAttribute('aria-label'), 'Talk to Priya');
  await f.open(); f.idle();
  assert.equal(f.$('#composerState').textContent, '');
  assert.ok(f.$('#actionIcon').querySelector('rect[rx="3"]'), 'microphone icon');
  f.$('#menuButton').click();
  assert.equal(f.$('#overflow').hidden, false);
  assert.deepEqual([...f.$('#overflow').querySelectorAll('a,button')].map(node => node.textContent.trim()), ['Dashboard']);
  f.w.document.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(f.$('#overflow').hidden, true);
  f.draft('  ');
  assert.equal(f.action.getAttribute('aria-label'), 'Talk to Priya');
  f.draft('Fixture message');
  assert.equal(f.action.getAttribute('aria-label'), 'Send message');
  assert.equal(f.action.title, 'Send message');
  assert.equal(f.$('#actionIcon').querySelector('rect'), null);
  assert.ok(f.$('#actionIcon').querySelector('path'));
  assert.equal(f.action.disabled, false);
  assert.equal(f.requests.length, 0, 'typing never sends automatically');
});

test('public action sends once while busy; fragmented Markdown becomes final highlighted code and exact copies', async t => {
  const f = await fixture(t); await f.open();
  f.send('  Fragmented Markdown fixture  ');
  assert.equal(f.$('.chat-shell').classList.contains('is-empty'), false);
  assert.equal(f.document.querySelector('#welcome'), null);
  assert.equal(f.thread.querySelector('.message--user').textContent, 'Fragmented Markdown fixture');
  assert.equal(f.$('#composerState').textContent, 'Working…');
  assert.ok(f.thread.querySelector('.typing'));
  f.draft('Queued draft');
  for (const method of ['action', 'form', 'enter']) f.activate(method);
  assert.equal(f.requests.length, 1, 'busy blocks duplicate sends through all public handlers');
  f.receive({ type: 'start' });
  const bubble = f.thread.querySelector('.message--priya');
  let stream = '';
  for (const part of markdownParts) {
    f.receive({ type: 'delta', text: part }); stream += part;
    assert.equal(bubble.textContent, stream, 'partial Markdown remains plain streaming text');
    assert.equal(bubble.querySelector('.rich-markdown, button'), null);
  }
  f.receive({ type: 'error', nonfatal: true, message: 'Fixture request is still busy.' });
  assert.equal(f.input.getAttribute('aria-busy'), 'true', 'nonfatal errors do not unlock an active request');
  f.receive({ type: 'done' }); f.idle();
  assert.equal(f.action.getAttribute('aria-label'), 'Send message', 'queued draft survives completion');
  assert.equal(bubble.querySelector('h1').textContent, 'Fixture response');
  assert.equal(bubble.querySelector('strong').textContent, 'bold');
  assert.equal(bubble.querySelectorAll('ul li').length, 2);
  assert.equal(bubble.querySelector('pre code').textContent, code);
  assert.ok(bubble.querySelector('pre code .hljs-keyword'), 'real built syntax highlighter ran');
  assert.equal(bubble.querySelector('safe'), null);
  await f.copy(bubble, 'Copy code', code);
  await f.copy(bubble, 'Copy reply', markdown);
});

test('done.reply replaces streamed tool markers and is the canonical Markdown/copy source', async t => {
  const f = await fixture(t); await f.open();
  const canonical = '# Canonical reply\n\nTool output is **complete**.\n\n```javascript\n' + code + '```';
  const marker = '<tool_call>{"name":"fixture_lookup","arguments":{}}</tool_call>';
  f.send('Canonical tool fixture'); f.receive({ type: 'start' });
  f.receive({ type: 'delta', text: marker.slice(0, 17) });
  f.receive({ type: 'delta', text: marker.slice(17) });
  const bubble = f.thread.querySelector('.message--priya');
  assert.equal(bubble.textContent, marker);
  f.receive({ type: 'done', reply: canonical }); f.idle();
  assert.equal(bubble.querySelector('h1').textContent, 'Canonical reply');
  assert.equal(bubble.querySelector('strong').textContent, 'complete');
  assert.equal(bubble.textContent.includes('tool_call'), false);
  assert.equal(bubble.textContent.includes('fixture_lookup'), false);
  await f.copy(bubble, 'Copy reply', canonical);
  await f.copy(bubble, 'Copy code', code);
});

test('done unlocks info-only commands, including an empty start bubble', async t => {
  const f = await fixture(t); await f.open();
  for (const start of [false, true]) {
    f.send(start ? 'list reminders' : 'documents', 'form');
    if (start) f.receive({ type: 'start' });
    f.receive({ type: 'info', background: true, message: 'Fixture background information' });
    f.receive({ type: 'info', message: 'Fixture command complete.' });
    assert.equal(f.input.getAttribute('aria-busy'), 'true', 'info is not a terminal event');
    f.receive({ type: 'done' }); f.idle();
    assert.equal(f.thread.querySelector('.message--priya'), null, 'no empty assistant reply retained');
    assert.equal(f.thread.textContent.includes('Fixture background information'), false);
  }
  assert.equal(f.thread.querySelectorAll('.message--system').length, 2);
});

test('public single quiz checks, submits, scores, and requests next; PRIOR rich copies remain alive', async t => {
  const f = await fixture(t); await f.open();
  const prior = f.reply();
  const priorTools = prior.querySelector('.rich-reply-tools');
  const section = f.interaction();
  assert.ok(section);
  assert.equal(prior.querySelector('.rich-reply-tools'), priorTools, 'previous replies are not rerendered');
  await f.copy(prior, 'Copy reply', markdown);
  await f.copy(prior, 'Copy code', code);
  const inputs = [...section.querySelectorAll('input')];
  assert.equal(inputs.length, 3);
  assert.ok(inputs.every(input => input.type === 'radio' && !input.disabled));
  assert.equal(new Set(inputs.map(input => input.name)).size, 1);
  assert.equal(section.querySelector('legend').textContent, quiz.prompt);
  assert.equal(section.querySelector('.rich-interaction-result').textContent, '');
  const submit = f.button(section, 'Check answer'), next = f.button(section, 'Next question');
  assert.equal(submit.disabled, true, 'no selection yet');
  assert.equal(next.hidden, true, 'answers are not revealed by public questions');
  select(f, section, 'three'); select(f, section, 'four');
  assert.deepEqual(inputs.filter(input => input.checked).map(input => input.value), ['four']);
  assert.equal(submit.disabled, false);
  submit.click(); await tick();
  assert.deepEqual(f.requests.at(-1), { type: 'interaction_answer', interactionId: quiz.id, selectedIds: ['four'] });
  assert.equal(f.input.getAttribute('aria-busy'), 'true');
  assert.equal(section.getAttribute('aria-busy'), 'true');
  assert.ok(inputs.every(input => input.disabled));
  const count = f.requests.length; submit.click();
  assert.equal(f.requests.length, count, 'double submit sends once');
  const result = { id: quiz.id, selectedIds: ['four'], correct: true,
    explanation: 'Two plus two gives four. <script>Fixture text only</script>', score: { correct: 1, answered: 1 } };
  f.receive({ type: 'interaction_result', result });
  assert.equal(section.dataset.result, 'correct');
  assert.equal(section.querySelector('.rich-result-heading').textContent, 'Correct.');
  assert.equal(section.querySelector('.rich-score').textContent, 'Score: 1 correct of 1 answered.');
  assert.ok(section.textContent.includes(result.explanation));
  assert.equal(section.querySelector('script'), null);
  assert.equal(next.hidden, false);
  assert.equal(next.disabled, true, 'result does not prematurely unlock the request');
  f.receive({ type: 'interaction_result', result: { ...result, correct: false, score: { correct: 0, answered: 2 } } });
  assert.equal(section.dataset.result, 'correct', 'duplicate result cannot rescore');
  f.receive({ type: 'done' }); f.idle();
  assert.equal(next.disabled, false);
  assert.equal(submit.disabled, true);
  next.click(); await tick();
  assert.deepEqual(f.requests.at(-1), { type: 'interaction_next', interactionId: quiz.id });
  assert.equal(next.disabled, true);
  assert.equal(f.input.getAttribute('aria-busy'), 'true');
  const nextCount = f.requests.length; next.click();
  assert.equal(f.requests.length, nextCount);
  f.receive({ type: 'interaction', interaction: { ...quiz, id: 'fixture-next', prompt: 'Next fixture question?' } });
  assert.equal(next.disabled, true, 'superseded question cannot request next again');
  await f.copy(prior, 'Copy reply', markdown);
  await f.copy(prior, 'Copy code', code);
  f.receive({ type: 'done' }); f.idle();
  const sections = f.thread.querySelectorAll('.rich-interaction');
  assert.equal(sections.length, 2);
  assert.ok([...sections[1].querySelectorAll('input')].every(input => !input.checked && !input.disabled));
  assert.equal(sections[1].querySelector('.rich-score'), null);
});

test('multiple public choices submit selected ids without correctness, score, or next', async t => {
  const f = await fixture(t); await f.open();
  const section = f.interaction(choice);
  const inputs = [...section.querySelectorAll('input')];
  assert.ok(inputs.every(input => input.type === 'checkbox'));
  select(f, section, 'code'); select(f, section, 'text'); select(f, section, 'table'); select(f, section, 'text');
  assert.deepEqual(inputs.filter(input => input.checked).map(input => input.value), ['code', 'table']);
  f.button(section, 'Submit choice').click(); await tick();
  assert.deepEqual(f.requests.at(-1), { type: 'interaction_answer', interactionId: choice.id, selectedIds: ['code', 'table'] });
  f.receive({ type: 'interaction_result', result: { id: choice.id, selectedIds: ['code', 'table'] } });
  f.receive({ type: 'done' }); f.idle();
  assert.equal(section.dataset.result, 'submitted');
  assert.equal(section.querySelector('.rich-result-heading').textContent, 'Choice submitted.');
  assert.equal(section.querySelector('.rich-score'), null);
  assert.equal(f.button(section, 'Next question').hidden, true);
  assert.ok(inputs.every(input => input.disabled));
});

test('interaction_clear expires only questions, not current or prior reply copy controls', async t => {
  const f = await fixture(t); await f.open();
  const prior = f.reply();
  const questionText = 'Pick one **fixture** answer.';
  const section = f.interaction(quiz, questionText), root = section.closest('.message--priya');
  select(f, section, 'four');
  f.receive({ type: 'interaction_clear' });
  allDisabled(section);
  assert.equal(section.querySelector('.rich-interaction-help').textContent, 'This question is no longer active.');
  const count = f.requests.length;
  f.button(section, 'Check answer').click();
  f.receive({ type: 'interaction_result', result: { id: quiz.id, selectedIds: ['four'], correct: true } });
  assert.equal(section.querySelector('.rich-interaction-result').textContent, '');
  assert.equal(f.requests.length, count);
  await f.copy(prior, 'Copy code', code);
  await f.copy(prior, 'Copy reply', markdown);
  await f.copy(root, 'Copy reply', questionText);
});

test('reset disposes stale renderer state and downloads, restores centered greeting, and permits id reuse', async t => {
  const f = await fixture(t); await f.open();
  const prior = f.reply(), staleCopy = f.button(prior, 'Copy reply');
  const section = f.interaction();
  select(f, section, 'four'); f.button(section, 'Check answer').click(); await tick();
  f.button(prior, 'Download .md').click();
  assert.equal(f.downloads.length, 1);
  assert.equal(f.downloads[0].name, 'priya-reply.md');
  assert.equal(f.revoked.length, 0);
  f.receive({ type: 'reset' });
  f.idle(); centered(f);
  assert.equal(f.thread.querySelector('.rich-content, .rich-interaction, .message, .typing'), null);
  assert.equal(prior.isConnected, false);
  allDisabled(section);
  assert.deepEqual(f.revoked, [f.downloads[0].url], 'reset revokes outstanding renderer URLs');
  const copyCount = f.copied.length, requestCount = f.requests.length;
  staleCopy.click(); f.button(section, 'Check answer').click(); await tick();
  assert.equal(f.copied.length, copyCount, 'detached copy handler is disposed');
  assert.equal(f.requests.length, requestCount);
  f.receive({ type: 'interaction_result', result: { id: quiz.id, selectedIds: ['four'], correct: true } });
  centered(f);
  const fresh = f.interaction();
  assert.notEqual(fresh, section);
  assert.equal(f.thread.querySelectorAll('.rich-interaction').length, 1, 'same id is no longer registered to the old root');
  assert.equal(fresh.querySelector('.rich-interaction-result').textContent, '');
  assert.ok([...fresh.querySelectorAll('input')].every(input => !input.disabled && !input.checked));
});

test('offline socket invalidates renderer controls and prevents sends or stale results', async t => {
  const f = await fixture(t); await f.open();
  const prior = f.reply(), section = f.interaction();
  select(f, section, 'four');
  f.socket.fail();
  assert.equal(f.action.disabled, true);
  assert.ok([...section.querySelectorAll('input')].every(input => input.disabled));
  f.socket.close();
  allDisabled(f.thread);
  assert.equal(f.$('#attachButton').disabled, true);
  assert.equal(f.$('#composerState').textContent, 'Reconnecting…');
  assert.equal(f.input.getAttribute('aria-busy'), 'false');
  const count = f.requests.length, copyCount = f.copied.length;
  f.draft('Offline fixture');
  for (const method of ['action', 'form', 'enter']) f.activate(method);
  f.button(prior, 'Copy reply').click(); f.button(section, 'Check answer').click();
  // A late queued message is delivered directly through the existing browser handler.
  f.socket.emit('message', new f.w.MessageEvent('message', { data: JSON.stringify({
    type: 'interaction_result', result: { id: quiz.id, selectedIds: ['four'], correct: true },
  }) }));
  await tick();
  assert.equal(f.requests.length, count);
  assert.equal(f.copied.length, copyCount);
  assert.equal(section.querySelector('.rich-interaction-result').textContent, '');
  allDisabled(f.thread);
});

test('schema-invalid blocks/results and Markdown never create arbitrary controls or reveal private keys', async t => {
  const f = await fixture(t); await f.open();
  const source = '<button onclick="fixture()">Arbitrary button</button>\n\n<input type="radio">\n\n' +
    '```choice\n{"prompt":"Unregistered fixture","options":["A","B"]}\n```';
  const root = f.reply(source);
  assert.equal(root.querySelector('input, form, script, [onclick], .rich-interaction'), null);
  assert.deepEqual([...root.querySelectorAll('button')].map(node => node.textContent), ['Copy code', 'Copy reply', 'Download .md']);
  const invalid = [
    null, [], 'not a block', {}, { ...quiz, id: '../fixture' },
    { ...quiz, purpose: 'form' }, { ...quiz, selection: 'arbitrary' }, { ...quiz, prompt: '' },
    { ...quiz, prompt: 'x'.repeat(4001) }, { ...quiz, options: [quiz.options[0]] },
    { ...quiz, options: [quiz.options[0], quiz.options[0]] },
    { ...quiz, options: [{ id: 'a', label: 42 }, { id: 'b', label: 'B' }] },
    { ...quiz, options: [{ id: 'a', label: 'A', onclick: 'fixture()' }, { id: 'b', label: 'B' }] },
    { ...quiz, correctIndexes: [1], explanation: 'PRIVATE FIXTURE ANSWER' },
    { ...quiz, controls: [{ type: 'button', action: 'fixture()' }] },
  ];
  for (const block of invalid) {
    f.send('Invalid schema fixture');
    f.receive({ type: 'interaction', interaction: block }); f.receive({ type: 'done' }); f.idle();
    assert.equal(f.thread.querySelector('.rich-interaction, input, form, script, [onclick]'), null);
    assert.equal(f.thread.textContent.includes('PRIVATE FIXTURE ANSWER'), false);
  }
  const section = f.interaction(quiz);
  select(f, section, 'four'); f.button(section, 'Check answer').click(); await tick();
  for (const result of [
    { id: quiz.id }, { id: quiz.id, selectedIds: ['unknown'] },
    { id: quiz.id, selectedIds: ['four', 'three'] }, { id: quiz.id, selectedIds: ['four', 'four'] },
    { id: quiz.id, selectedIds: ['four'], correct: 'yes' },
    { id: quiz.id, selectedIds: ['four'], score: { correct: 2, answered: 1 } },
    { id: quiz.id, selectedIds: ['four'], controls: [{ type: 'button' }] },
    { id: 'different-fixture', selectedIds: ['four'], correct: true },
  ]) {
    f.receive({ type: 'interaction_result', result });
    assert.equal(section.dataset.result, undefined);
    assert.equal(section.querySelector('.rich-score'), null);
    assert.equal(f.input.getAttribute('aria-busy'), 'true', 'invalid results do not complete requests');
    assert.equal(section.querySelectorAll('button').length, 2);
  }
  f.receive({ type: 'interaction_result', result: { id: quiz.id, selectedIds: ['four'], correct: true } });
  f.receive({ type: 'done' }); f.idle();
  assert.equal(section.dataset.result, 'correct', 'valid results still work after schema errors');
});

test('fatal interaction errors preserve selections and permit answer/next retries through public controls', async t => {
  const f = await fixture(t); await f.open();
  const section = f.interaction(), submit = f.button(section, 'Check answer');
  select(f, section, 'four'); submit.click(); await tick();
  f.receive({ type: 'error', message: 'Fixture answer rejected; retry.' }); f.idle();
  assert.equal(section.querySelector('input[value="four"]').checked, true);
  assert.equal(submit.disabled, false);
  assert.ok(section.textContent.includes('Fixture answer rejected; retry.'));
  assert.ok(f.$('.toast-host').textContent.includes('Fixture answer rejected; retry.'));
  submit.click(); await tick();
  assert.equal(f.requests.filter(request => request.type === 'interaction_answer').length, 2);
  f.receive({ type: 'interaction_result', result: { id: quiz.id, selectedIds: ['four'], correct: true, score: { correct: 1, answered: 1 } } });
  f.receive({ type: 'done' }); f.idle();
  const next = f.button(section, 'Next question');
  next.click(); await tick();
  f.receive({ type: 'error', message: 'Fixture next question failed; retry.' }); f.idle();
  assert.equal(next.disabled, false);
  assert.equal(section.dataset.result, 'correct');
  assert.equal(section.querySelector('.rich-score').textContent, 'Score: 1 correct of 1 answered.');
  assert.ok(section.textContent.includes('Fixture next question failed; retry.'));
  next.click(); await tick();
  assert.equal(f.requests.filter(request => request.type === 'interaction_next').length, 2);
  f.receive({ type: 'interaction', interaction: { ...quiz, id: 'fixture-retry-next' } });
  f.receive({ type: 'done' }); f.idle();
});

test('thinking renders in a collapsed-by-default expandable block separate from the reply', async t => {
  const f = await fixture(t); await f.open();
  f.send('Explain step by step');
  f.receive({ type: 'start' });
  f.receive({ type: 'step', step: 1, phase: 'thinking', detail: 'Thinking about next step…' });
  assert.equal(f.thread.querySelectorAll('.message--system').length, 0, 'step updates must not clutter message history');
  assert.equal(f.thread.querySelector('.typing').textContent, 'Thinking about next step…');
  f.receive({ type: 'thinking', step: 1, text: 'First inspect ' });
  f.receive({ type: 'thinking', step: 1, text: 'available options.' });
  const details = f.thread.querySelector('details.thinking');
  assert.ok(details, 'thinking block created');
  assert.equal(details.open, false, 'thinking starts collapsed');
  assert.equal(details.querySelector('.thinking__body').textContent, 'First inspect available options.');
  f.receive({ type: 'delta', text: 'Direct answer.' });
  f.receive({ type: 'done', reply: 'Direct answer.' }); f.idle();
  assert.equal(details.querySelector('.thinking__summary').textContent, 'Show thinking');
  const reply = f.thread.querySelector('.message--priya');
  assert.equal(details.nextElementSibling, reply, 'thinking block stays outside and above the reply bubble');
  assert.equal(reply.querySelector('.rich-markdown').textContent.trim(), 'Direct answer.');
  assert.equal(reply.textContent.includes('First inspect'), false);
  details.open = true;
  assert.equal(details.open, true, 'user can expand thinking details');
});
