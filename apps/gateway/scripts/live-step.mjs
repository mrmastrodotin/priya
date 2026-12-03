// Stepwise live driver. Sends one task, then blocks after each approval request
// so the owner's decision can be relayed deliberately instead of auto-approved.
//
// Commands are read from stdin, one per line:
//   approve <id>   execute the pending frozen action
//   cancel <id>    refuse it
//   say <text>     send another chat message
//   quit           disconnect
import WebSocket from "ws";
import readline from "node:readline";
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";

const url = process.env.SMOKE_URL ?? "ws://127.0.0.1:3010";
const task = process.argv[2] ?? "Open Notepad, type a paragraph, save it, then verify.";
// Commands can arrive on stdin OR by appending a line to this file, which lets a
// supervised run be driven without touching the process (killing it would
// discard a pending approval, since approvals are bound to the connection).
const commandFile = process.env.LIVE_CMD_FILE ?? "";
const ws = new WebSocket(url);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
const started = Date.now();
const stamp = () => `+${((Date.now() - started) / 1000).toFixed(1)}s`;
let pending = null;
let closed = false;
let consumedOffset = 0;

const emit = (line) => { console.log(line); };

function executeCommand(line) {
  const text = line.trim();
  if (!text) return;
  const [command, ...rest] = text.split(/\s+/);
  const value = rest.join(" ");
  if (command === "approve" || command === "cancel") {
    if (!value) { emit("usage: approve <id>"); return; }
    const type = command === "approve" ? "confirm_os_action" : "cancel_os_action";
    ws.send(JSON.stringify({ type, confirmationId: value }));
    pending = null;
    emit(`[${stamp()}] sent ${type} for ${value}`);
    return;
  }
  if (command === "say") {
    ws.send(JSON.stringify({ type: "chat", text: value }));
    emit(`[${stamp()}] sent chat: ${value}`);
    return;
  }
  if (command === "quit") { closed = true; rl.close(); ws.close(); return; }
  emit('commands: approve <id> | cancel <id> | say <text> | quit');
}

if (commandFile) {
  // Start from an empty command file so a previous run's approvals never replay.
  try { writeFileSync(commandFile, ""); } catch { /* first run */ }
  // Poll the command file; every complete new line is one command.
  setInterval(() => {
    let content;
    try { content = readFileSync(commandFile, "utf8"); } catch { return; }
    if (content.length <= consumedOffset) return;
    const fresh = content.slice(consumedOffset);
    consumedOffset = content.length;
    for (const line of fresh.split(/\r?\n/)) executeCommand(line);
  }, 500).unref();
}

ws.on("open", () => {
  emit(`[${stamp()}] connected · task: ${task}`);
  ws.send(JSON.stringify({ type: "chat", text: task }));
});

ws.on("message", (raw) => {
  let m;
  try { m = JSON.parse(String(raw)); } catch { return; }
  if (m.type === "delta") { process.stdout.write(m.text); return; }
  if (m.type === "start") { emit(`\n[${stamp()}] start`); return; }
  if (m.type === "first-token") return;
  if (m.type === "approval") {
    pending = m.id;
    emit(`\n[${stamp()}] APPROVAL ${m.id}`);
    emit(`tool: ${m.tool}`);
    emit("--- preview ---");
    emit(m.preview);
    emit("--- end preview ---");
    emit(`expires ${m.expiresAt}`);
    emit(`awaiting owner: approve ${m.id} | cancel ${m.id}`);
    return;
  }
  if (m.type === "approval_expired") { pending = null; emit(`\n[${stamp()}] EXPIRED ${m.id}: ${m.message}`); return; }
  if (m.type === "info") { emit(`\n[${stamp()}] info: ${m.message}`); return; }
  if (m.type === "done") {
    emit(`\n[${stamp()}] done: ${m.reply ?? ""}`);
    emit(pending ? "note: an approval is still pending" : "complete");
    return;
  }
  if (m.type === "error") { emit(`\n[${stamp()}] error: ${m.message}`); return; }
  const brief = { ...m };
  delete brief.type;
  for (const key of Object.keys(brief)) {
    if (typeof brief[key] === "string" && brief[key].length > 400) brief[key] = `${brief[key].slice(0, 400)}…`;
  }
  emit(`\n[${stamp()}] ${m.type}: ${JSON.stringify(brief)}`);
});

rl.on("line", (line) => {
  const [command, ...rest] = line.trim().split(/\s+/);
  const value = rest.join(" ");
  if (command === "approve" || command === "cancel") {
    if (!value) { emit("usage: approve <id>"); return; }
    const type = command === "approve" ? "confirm_os_action" : "cancel_os_action";
    ws.send(JSON.stringify({ type, confirmationId: value }));
    pending = null;
    emit(`[${stamp()}] sent ${type} for ${value}`);
    return;
  }
  if (command === "say") {
    ws.send(JSON.stringify({ type: "chat", text: value }));
    emit(`[${stamp()}] sent chat: ${value}`);
    return;
  }
  if (command === "quit") { closed = true; rl.close(); ws.close(); return; }
  emit('commands: approve <id> | cancel <id> | say <text> | quit');
});

ws.on("close", () => { if (!closed) emit(`[${stamp()}] socket closed`); });
ws.on("error", (error) => { console.error(`ws error: ${error.message}`); process.exit(1); });
