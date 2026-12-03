// Live interactive session driver for the Notepad end-to-end task.
//
// It sends one task and prints every event, including approval cards. Nothing is
// executed without an explicit "approve <id>" typed at the prompt, so the owner
// stays in control of every desktop action.
import WebSocket from "ws";
import readline from "node:readline";

const url = process.env.SMOKE_URL ?? "ws://127.0.0.1:3010";
const task = process.argv[2] ?? "Open Notepad and type a short paragraph, then stop so I can approve saving.";
const ws = new WebSocket(url);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let pendingApproval = null;

ws.on("open", () => {
  console.log(`connected; task: ${task}\n`);
  ws.send(JSON.stringify({ type: "chat", text: task }));
});

ws.on("message", (raw) => {
  let m;
  try { m = JSON.parse(String(raw)); } catch { return; }
  if (m.type === "delta") { process.stdout.write(m.text); return; }
  if (m.type === "approval") {
    pendingApproval = m.id;
    console.log(`\n\n--- APPROVAL REQUIRED (id ${m.id}) ---`);
    console.log(m.preview);
    console.log(`--- expires ${m.expiresAt} ---`);
    console.log('type "approve" to execute or "cancel" to refuse\n');
    return;
  }
  if (m.type === "approval_expired") { pendingApproval = null; console.log(`\n[expired] ${m.message}`); return; }
  if (m.type === "done") {
    console.log(`\n\n[done] ${m.reply ?? ""}`);
    if (pendingApproval) console.log("[an approval is still pending]");
    else { rl.close(); ws.close(); }
    return;
  }
  if (m.type === "error") { console.log(`\n[error] ${m.message}`); return; }
  if (m.type === "info") { console.log(`\n[info] ${m.message}`); return; }
  if (m.type === "start") { console.log("\n[start]"); return; }
  if (m.type === "first-token") return;
  const brief = { ...m };
  delete brief.type;
  for (const key of Object.keys(brief)) {
    if (typeof brief[key] === "string" && brief[key].length > 300) brief[key] = `${brief[key].slice(0, 300)}…`;
  }
  console.log(`\n<${m.type}>`, JSON.stringify(brief));
});

rl.on("line", (line) => {
  const text = line.trim().toLowerCase();
  if (!pendingApproval) {
    if (text === "quit") { rl.close(); ws.close(); }
    else console.log("No approval pending. Type the next instruction, or quit.");
    return;
  }
  if (text === "approve" || text === "cancel") {
    const type = text === "approve" ? "confirm_os_action" : "cancel_os_action";
    ws.send(JSON.stringify({ type, confirmationId: pendingApproval }));
    pendingApproval = null;
    console.log(`[${text} sent]`);
  } else {
    console.log('Type "approve" or "cancel".');
  }
});

ws.on("error", (error) => { console.error(`ws error: ${error.message}`); process.exit(1); });
