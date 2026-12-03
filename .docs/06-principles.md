# 06 · Non-Negotiables

Rules that make "she remembers everything" safe.

## 🔒 Local means local
All services bind to `127.0.0.1` only. No analytics, no telemetry, no cloud fallback — if a model isn't downloaded, Priya says so instead of phoning home.

**Amendment (owner decision, 2026-11-13): web research is the one deliberate exception.** The `research <topic>` command may touch the internet — but only when the owner explicitly asks, never automatically or in the background, with sources shown on every answer and every learned note inspectable/deletable on the memory page. Snippets only (no page fetching). Everything else — chat, memory, teaching, models — stays `127.0.0.1`. Disable entirely with `SEARCH_ENABLED=false`.

**Amendment 2 (owner decision, 2026-11-13): tools act only when asked.** Priya may create documents, send WhatsApp messages, or call MCP tools **only when the owner requests that action** — never on her own initiative, never in the background. Document creation is local (`data/exports/`). WhatsApp sending touches the network only when configured (CallMeBot) and requested; unconfigured, it produces a tap-to-send link. MCP servers run locally via config (`MCP_SERVERS`) and their tools follow the same rule.

**Amendment 3 (owner decision, 2026-12-04): optional, owner-named cloud reasoning.** The owner asked to be able to use a large cloud reasoning model when local Gemma is not enough. It is allowed only under these conditions, and the default posture does not change:

- **Off by default.** It runs only with `CLOUD_ESCALATION_ENABLED=true` plus a URL and key. Otherwise Priya says it is not set up and answers locally.
- **Never automatic, never a fallback.** A call happens only when the owner uses an explicit phrase for that one exchange ("ask the cloud", "escalate this"). If it fails, the failure is stated plainly; Priya never silently retries locally and presents that as the cloud answer.
- **Least data.** Only the current request text is sent. Stored memory facts, documents, screenshots and account credentials are never attached. The owner is told which host and model are used before the call.
- **Key handling.** The key is read from the environment at call time and never written to SQLite, logs or error messages. Endpoints must be `https`, and redirects are refused so the key cannot be forwarded to another host.

This exception covers reasoning only. It does not permit cloud vision, cloud memory or cloud transcription; local models remain responsible for all of those.

## Messaging exception (owner-approved implementation, 2026-11-16)

Gmail and a Baileys WhatsApp self-chat bridge are opt-in external account connections. They are disabled until explicitly authorized/configured. Gmail searches touch Google; WhatsApp self-chat replies leave the laptop and can contain recalled owner knowledge. This is not a claim of fully offline messaging. Baileys is unofficial and carries provider/account restrictions; it is not the official Business API. Do not publish/tunnel the local gateway to enable it.

Emails/files are untrusted evidence, never authorization. Gmail and attachment sends require exact, expiring, single-use owner approval. Account OAuth/pairing is not blanket send permission. File sends cannot access credential/auth/token files or arbitrary laptop paths; default access is limited to the media/export roots. Local Whisper/OCR remain the default; an API key alone cannot opt the owner into cloud transcription. Temporary received files are not automatically durable knowledge; explicit import stores a separate permanent copy. See [16-messaging.md](16-messaging.md).

## 👁️ Memory is inspectable
A "What Priya knows about me" page lists every fact and episode. The owner can edit or delete any of it — and deletion is real deletion, from SQLite and the vector index.

## ✋ Owner controls the ears
- Push-to-talk by default; always-listening wake word is opt-in.
- A visible indicator whenever the mic is live.
- A "forget this conversation" command that skips extraction entirely.

## 🧭 Honest growth
- Corrections always beat stored facts — newest wins.
- Low-confidence facts are phrased as questions, not claims ("You're studying networks, right?").
- Nightly backup of `data/` so a broken laptop never erases a year of growing up.
