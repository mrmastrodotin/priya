// UI-only preview fixtures: never opens the personal database or calls models.
import http from "node:http";
import fs from "node:fs";
import { WebSocketServer } from "ws";
import { InteractionSession } from "../src/interactions.ts";
const web = new URL("../../../web/", import.meta.url);
const facts = [{ id: 901, category: "study", fact: "Fixture: reviewing an uploaded lesson", importance: .8, confidence: .9, source: "owner", source_chat: null, created_at: "2026-11-01T10:00:00Z", updated_at: "2026-11-01T10:00:00Z" }];
const docs = [{ id: 902, name: "Fixture lesson with a deliberately long filename for small screen layout.md", chunks: 2, created_at: "2026-11-01T10:00:00Z" }];
const episodes = [{ id: 903, summary: "Fixture: practised lesson exercises. These full details should remain hidden until expanded.", created_at: "2026-11-01T10:00:00Z" }];
const knowledge = [{ id: 904, topic: "Fixture research topic", note: "Fixture-only research note.", sources: "https://example.com/", learned_at: "2026-11-01T10:00:00Z" }];
const reminders = [{ id: 905, text: "Fixture revision reminder", due_at: "2026-11-17T12:00:00Z" }];
const state = { requests: [], uploads: 0 };
function json(res, data, status = 200) { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); }
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://fixture").pathname;
  if (pathname === "/fixture-state") return json(res, state);
  if (pathname === "/api/health") return json(res, { ok: true, model: "fixture-model", ollama: "up", voice: "up", port: 4310 });
  if (pathname === "/api/facts" && req.method === "GET") return json(res, { facts });
  if (pathname === "/api/episodes") return json(res, { episodes });
  if (pathname === "/api/knowledge") return json(res, { knowledge });
  if (pathname === "/api/reminders") return json(res, { reminders });
  if (pathname === "/api/documents" && req.method === "GET") return json(res, { documents: docs, active: docs[0]?.name || "" });
  if (pathname.startsWith("/api/")) {
    let body = ""; for await (const c of req) body += c;
    const input = body ? JSON.parse(body) : {};
    if (pathname === "/api/documents" && req.method === "POST") {
      state.uploads++; return json(res, { id: 906, name: input.name, chunks: 2, preview: "Fixture upload" }, 201);
    }
    if (pathname === "/api/facts" && req.method === "POST") {
      const f = { ...facts[0], ...input, id: 907 }; facts.push(f); return json(res, f, 201);
    }
    if (/\/api\/facts\/\d+$/.test(pathname) && req.method === "PUT") {
      const f = facts.find(f => f.id === Number(pathname.split("/").pop())); Object.assign(f, input); return json(res, f);
    }
    if (req.method === "DELETE") {
      const id = Number(pathname.split("/").pop());
      const list = pathname.includes("facts") ? facts : pathname.includes("documents") ? docs : pathname.includes("episodes") ? episodes : pathname.includes("knowledge") ? knowledge : reminders;
      const i = list.findIndex(x => x.id === id); if (i >= 0) list.splice(i, 1); return json(res, { deleted: i >= 0 });
    }
    return json(res, { old: facts[0], replacement: { ...facts[0], ...input } });
  }
  if (pathname === "/memory" || pathname === "/memory.html") { res.writeHead(302, { location: "/dashboard" }); return res.end(); }
  const files = { "/": "index.html", "/index.html": "index.html", "/dashboard": "dashboard.html", "/app.css": "app.css", "/app.js": "app.js", "/assets/rich.js": "assets/rich.js", "/assets/diagram.js": "assets/diagram.js", "/assets/chart.js": "assets/chart.js", "/assets/rich.css": "assets/rich.css" };
  if (!files[pathname]) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "content-type": pathname.endsWith("css") ? "text/css" : pathname.endsWith("js") ? "text/javascript" : "text/html", "cache-control": "no-store" });
  res.end(fs.readFileSync(new URL(files[pathname], web)));
});
const wss = new WebSocketServer({ server });
const RICH_SAMPLE = [
  '# Fixture rich reply',
  'A **formatted** response with a list, code, diagrams and data.',
  '- This is fixture data, not personal memory.\n- Everything renders locally.',
  '| Item | Value |\n| --- | --- |\n| Practice | 3 |\n| Revision | 2 |',
  '```python\ndef greet(name):\n    return f"Hello, {name}"\n```',
  '```mermaid\nflowchart LR\nA[Upload lesson] --> B[Read context]\nB --> C[Discuss lesson]\n```',
  '```chart\n{"type":"bar","title":"Fixture study sessions","labels":["Practice","Revision"],"series":[{"label":"Sessions","values":[3,2]}]}\n```'
].join('\n\n');
wss.on("connection", ws => {
  const interactionState = new InteractionSession();
  const emit = event => ws.send(JSON.stringify(event));
  function question() {
    const block = interactionState.addQuestion({ prompt: 'Fixture: which value equals 2 + 2?', options: ['3', '4', '5'], correctIndexes: [1], explanation: 'Adding two and two gives four.' });
    emit({ type: 'interaction', interaction: block }); emit({ type: 'done' });
  }
  ws.on("message", raw => {
    const msg = JSON.parse(String(raw)); state.requests.push(msg.type === "voice" ? { type: "voice" } : msg);
    try {
      if (msg.type === 'interaction_answer') { emit({type:'interaction_result',result:interactionState.answer(msg.interactionId,msg.selectedIds).result}); return emit({type:'done'}); }
      if (msg.type === 'interaction_next') { interactionState.next(msg.interactionId); question(); return; }
      if (/multiple.choice quiz/i.test(msg.text || '')) { interactionState.startQuiz('fixture','single'); question(); return; }
      if (/selection fixture/i.test(msg.text || '')) { emit({type:'interaction',interaction:interactionState.addChoice({prompt:'Select fixture formats',selection:'multiple',options:['Code','Diagram','Chart']})}); return emit({type:'done'}); }
      if (msg.type === "reset" || msg.text === 'start fresh') { interactionState.clear(); return emit({ type: "reset" }); }
    } catch(error) { return emit({type:'error',message:error.message}); }
    if (/list reminders|documents|forget this conversation/i.test(msg.text || "")) {
      ws.send(JSON.stringify({ type: "info", message: "Fixture command complete." })); return ws.send(JSON.stringify({ type: "done" }));
    }
    ws.send(JSON.stringify({ type: "start" }));
    setTimeout(() => {
      ws.send(JSON.stringify({ type: "info", background: true, message: "Fixture background memory event" }));
      const reply = /rich fixture/i.test(msg.text || '') ? RICH_SAMPLE : "Fixture reply: the chat connection is working.";
      ws.send(JSON.stringify({ type: "delta", text: reply }));
      ws.send(JSON.stringify({ type: "done", reply, stats: { evalTokens: 9, evalTps: 20, firstTokenMs: 100 } }));
    }, 700);
  });
});
server.listen(4310, "127.0.0.1", () => console.log("UI fixture preview: http://localhost:4310"));
