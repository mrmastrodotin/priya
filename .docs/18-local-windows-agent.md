# Local Windows agent integration

This update extends the existing gateway, Ollama brain, global-hybrid SQLite memory, review worker and PM2 setup. It does not install an agent framework or require a subscription. WhatsApp/Gmail still use their internet services; “local” describes model inference, storage and desktop tools, not offline WhatsApp connectivity.

## Owner setup still required

The requested `.env` flags are enabled, with quoted-value parsing:

```dotenv
MY_WHATSAPP_JID=
WHATSAPP_BRIDGE_ENABLED=true
ALLOWED_ROOT_PATHS="*"
TERMINAL_ENABLED="true"
COMPUTER_USE_ENABLED="true"
COMPUTER_USE_MAX_STEPS="12"
REQUIRE_CONFIRMATION_FOR_RISKY="true"
```

The JID is deliberately blank because no real owner JID was supplied. Do not paste the sample account number. Stop the old gateway deliberately before linking/cutover, then run in your own interactive terminal:

```powershell
npm --prefix apps/gateway run whatsapp:connect
```

Scan the QR through WhatsApp Linked devices. The CLI discovers and prints the authenticated self JID if blank; set that exact value locally in `.env`. Credentials go to root `whatsapp_auth/` unless an existing `data/whatsapp-auth/creds.json` login is detected, in which case it is retained in place. No credentials are copied or entered in source. Gateway/PM2 startup never displays QR/account keys in logs or pairs accounts automatically.

Then set the same stable PM2 home for all process-control commands:

```powershell
$env:PM2_HOME = Join-Path $env:LOCALAPPDATA 'Priya/pm2'
npm --prefix apps/gateway run daemon:start
npm --prefix apps/gateway run daemon:logs
```

Do not start a second gateway against the same SQLite/account state. The running owner agent was not stopped/replaced by this implementation. Windows startup tasks are still manual; see [17-windows-daemon.md](17-windows-daemon.md). Sleep/lock/power loss/dependency outages can prevent operation; PM2 cannot guarantee 24/7 availability on a sleeping laptop.

## Tool modules

`src/tools/index.ts` registers existing memory/files/system/WhatsApp/Gmail tools plus computer MCP discovery. `src/tools/registry.ts` provides guarded execution, validated preparation, signal propagation, one-shot approved execution and clean error strings. Optional MCP failures do not stop chat or memory.

- `listDirectory({dirPath,recursive?})`: depth at most 3, result cap 200.
- `searchFiles({rootDir,query,extension?})`: bounded filename search, excludes node_modules, .git, AppData, credential paths and links.
- `readFileContent({filePath})`: regular UTF-8/code or PDF through local PDFParse, at most 25 MiB input and 15,000 output characters.
- `writeOrEditFile({filePath,content,mode:'overwrite'|'append'})`: frozen exact preview, bounded write. Omitted mode retains overwrite compatibility.
- `patchFile({filePath,targetBlock,replacementBlock})`: exactly one literal match; original bytes backed up to `data/file_backups/` before patching. Existing oldText/newText aliases remain supported.
- `copyOrMoveFile({sourcePath,destinationPath,operation:'copy'|'move'})`: validated staging, original-destination backup, cross-drive fallback. If source deletion fails after copying, report the partial state rather than retry. Existing targetPath/move aliases remain supported.
- `revealInExplorer({filePath})`: approved shell-free Explorer launch.
- `runPowerShell({command,workingDir?})`: trusted PowerShell executable, no profile/noninteractive, bounded output and 30-second default deadline. Only exact bare Get-Date/Get-Location are automatic. All other commands require YES with risky confirmation enabled; the destructive-pattern list is not the sole protection.
- `openApplication({appOrUrl})`: approved fixed JSON-stdin Start-Process helper for installed applications or validated HTTP/HTTPS URLs. No generated/evaluated PowerShell source and no server-side URL fetching.
- `notifyMeOnWhatsApp({text})`: owner-only fixed-recipient Baileys notification. Trusted scheduled reminders are wired to it when the bridge is connected; other trusted application events can call its exported function. The old `send_whatsapp` is an owner-only alias, no CallMeBot or recipient override.
- `sendWhatsAppFile({filePath,caption?})`: exact disclosure preview/YES, files from allowed roots, credential/auth denial and change/hash revalidation.
- Existing `search_memory`, Gmail tools and `create_doc` remain. `create_doc` has the narrow direct-new-export exception and cannot overwrite an existing file.

Wildcard roots cover local Windows drives, not UNC/device paths or secrets. USERPROFILE `~` expansion is supported. Junctions/symlinks/hardlinks and configured Gmail/WhatsApp credential targets are refused. Self-edits check cwd and project root, including a move source. Arbitrary approved PowerShell and GUI actions have broad user-account permissions: this is not an OS sandbox and those programs can bypass helper-level file rules. Review exact previews carefully.

## Computer-use MCP, not homemade GUI automation

The active backend is local MIT `domdomegg/computer-use-mcp`, pinned at 1.8.0. It is launched directly by Node from the installed npm package (equivalent to the cached stdio npx package without Windows npx.cmd problems). `MCP_TRANSPORT=stdio` is explicit; its unauthenticated HTTP mode is not used. The previous native helper is no longer registered as the active computer backend.

Startup discovers all schemas/pages. This release exposes `mcp.computer.computer({action,coordinate?,text?,confirmBeforeAction?})`, with actions key/type/mouse_move/click/drag/scroll/get_screenshot/get_cursor_position. Coordinates are screenshot IMAGE pixels; upstream handles scaling to screen coordinates. Priya must not scale them a second time.

Every native call, including screenshots/cursor calls/failures and calls after approval, debits the same per-task computer budget (at most 12). Local rejections/previews do not execute a native call. Tasks also have a separate 24-iteration total-tool limit and bounded context/output. Approval resumes retain counters.

The runner takes/analyzes a screenshot before input. After input, the observation is invalidated and another screenshot is required. If an action was proposed without a screenshot, its earlier coordinates are discarded and the brain must choose again from the new visual evidence. All GUI inputs conservatively require YES; the agent cannot opt itself out with confirmBeforeAction:false. This covers final Send/Enter operations without pretending that a thin middleware reliably identifies every email/chat window. It is intentionally stricter than final-send-only confirmation.

Gemma remains the text reasoning brain. Existing MiniCPM is called locally as a separate visual observer, with no tools or approval authority, to describe images and bounded image-space targets. Screenshots and incoming images are not sent to a cloud model. Perception errors stop inputs; visual coordinates/model accuracy are not certified by passing mocked tests. No new model is downloaded. A locked/headless desktop or missing native dependencies may prevent actions.

Captures stay in `data/computer-artifacts/`, with bounded PNG validation, a newest-24 cap and 24-hour cleanup on capture. `/screen` sends one explicitly requested capture to the owner, never another recipient. Privacy depends on your Windows account ACLs and what is visible on the desktop; do not expose sensitive windows casually.

## WhatsApp commands, attachments and approvals

Only live notify messages in authenticated owner self-chat are processed, with mandatory owner-authorship, strict identity checks, bounded durable outbound IDs and echo/replay suppression. Groups and other contacts are never instructed or replied to. PN/LID aliases only come from the linked account, never incoming alternate IDs.

- `/status`: task/approval/computer availability.
- `/health`: uptime, RAM, safe feature flags and DB main/WAL/SHM sizes.
- `/screen`: one guarded screenshot/send to self, no subsequent click authorization.
- `/clear`: cancel active context/approval while preserving long-term memory.
- `/restart`: send `Restarting...`, finish the inbound ledger, defer clean exit 0 for PM2.
- `YES` / `NO`: direct owner-text approval/denial, expires after 120 seconds. Quoted/media/model content cannot approve. Consumption happens once before execution, and an old queued reply cannot approve a newer offer.

Approval is a suspended task, not a Promise waiting inside the inbound queue. The next direct reply executes or cancels it and returns the actual result to the same task. Disconnect/reset/shutdown invalidate pending state. A new task cannot silently replace pending consent. Browser-originated protected/send actions use the same WhatsApp lane; existing quiz/choice answers never authorize OS tools.

Incoming files use private unique subdirectories beneath whatsapp_media with timestamped filenames; that avoids untrusted-file name collisions while preserving the local path. Text/code/PDF context is capped at 12,000 characters. Images retain base64 for local perception. Local Whisper STT is reused for voice notes; if unavailable the saved path is returned. Cloud-key transcription is intentionally not added to this zero-subscription local build. Temporary media expires after 24 hours. Explicit import retains a permanent library copy through the existing ingestion pipeline.

## Task orchestration (Phase 1+2, built 2026-11-20, Gemma-only)

Owner decision: NO cloud planner and NO model swap; reliability comes from scaffolding around the existing Gemma brain. The Dahl endpoint discussion was rejected for integration.

- **Strategy library** (`strategies` table in `priya.db`, same store): seeded with eight proven templates (build-fix loop, surgical patch, documents, desktop app operation, WhatsApp sends, file organization, research, diagnosis). Retrieved per task with the same hybrid embedding + FTS + reliability weighting used elsewhere; failures decay templates instead of deleting them. Background indexing embeds strategies via the existing maintenance tick. Owners can inspect/delete rows; learned-strategy extraction (Phase 3) will join these.
- **Task store** (`data/tasks.db`, separate from memory): title, question, plan, step index, bounded system prompt, last observation, strategy ids, result/error. Restart marks running tasks `paused`; the owner says `continue task` on WhatsApp to resume from the persisted plan (lost approvals are cancelled honestly).
- **Planner**: Gemma structured-output call (`think:false`, JSON schema) produces at most 6 steps from the enabled tool list plus retrieved strategies; invalid/empty plans fall back to the plain reply loop. The plan is injected as a bounded system block; the context trimmer may drop it under pressure rather than drop observations.
- **Executor** (`src/agent/engine.ts` over `src/agent/turn.ts`): the existing guarded loop gains per-tool verification notes (re-read after file edits, exit-code check after commands, screenshot re-analysis after GUI input, send results authoritative), one bounded re-plan per failure before an honest stop, and task-row persistence after each step.
- **Guardrails unchanged**: step budgets, the 12-call computer cap, and WhatsApp YES/NO pauses that resume the same task. Chat without action verbs skips planning entirely (no extra model call). Tasks are serialized: one active task per channel; a second request is refused until done or cleared.
- **Verification**: `npm --prefix apps/gateway run orchestration:test` (strategy store + task engine on fixtures); full suites listed below still pass, including the isolated real-gateway startup that now seeds the library and marks interrupted tasks.

## Orchestration Phase 3+4 (built 2026-11-20, same day)

- **Learned strategies**: every verified task success with at least two distinct tool actions is distilled into a `learned` strategy row (trigger = the owner's request, body = the exact executed `tool(args)` sequence plus the satisfying reply). Near-duplicate successes reinforce the existing template instead of duplicating it (embedding + lexical similarity score at 0.7). Failed tasks and single-action tasks teach nothing. The library is capped at 200 rows; the weakest learned template is removed when full. Learned rows join the seeds in retrieval and outcome weighting automatically.
- **Trajectory log** (`trajectories` table in `data/tasks.db`): each finished task records channel, question, title, plan, the executed action sequence, consulted strategy ids, outcome and the final reply. This is the durable (question, plan, action, result, outcome) dataset the earlier RL direction asked for; export can be added later without schema changes.
- **Global FIFO queue**: planned tasks serialize across BOTH channels (browser and WhatsApp share one promise-chain lock), correct for one Ollama, one desktop, one owner. Plain chat is never queued. A WhatsApp turn whose task is queued behind a browser task waits, bounded by the existing inbound queue limits; the queue is FIFO by request arrival.
- **Owner surfaces**: `/api/tasks` (read-only recent tasks with status/plan/steps), `/api/strategies` (GET list, DELETE by id), and two new dashboard sections, Tasks and Strategies, following the existing collapsed-details design. Strategy deletion is the owner-correction path; task rows are an activity record and are not deletable from the dashboard.
- **Verification additions**: `taskstore-test.ts` (legacy-database migration, action tracking, trajectory roundtrip) and extended engine tests (learning from a two-action success, identical rerun reinforcing instead of duplicating, single-action and failed tasks teaching nothing, cross-engine FIFO ordering with a gated planner). The isolated real-gateway test now asserts both new APIs and the eight seeded strategies.

## Verification and remaining limits

Run from the repository:

```powershell
npm --prefix apps/gateway run check
npm --prefix apps/gateway run check:ui
npm --prefix apps/gateway run tools:test
npm --prefix apps/gateway run orchestration:test
npm --prefix apps/gateway run agent:test
npm --prefix apps/gateway run messaging:test
npm --prefix apps/gateway run memory-test
npm --prefix apps/gateway run rich-test
npm --prefix apps/gateway run live-test
npm --prefix apps/gateway run runtime:test
npm --prefix apps/gateway run computer:check
npm --prefix apps/gateway run pm2:test
```

`computer:check` only starts the real local provider and lists schemas, then closes it. No screenshots/input are performed. `agent:test` includes 23 mock MCP checks and 16 mock PowerShell/config checks plus resumable-task/expiry/vision routing fixtures. File suites include a real distinct-volume move using only temporary directories. Other integration tests use temporary SQLite, mocks and unused loopback ports. PM2 verification uses a private temporary PM2_HOME and separate fixture name.

The enabled prompt was explicitly tested against the existing 4096-token context budget. All enabled tool names are listed, while request-relevant argument schemas are expanded to leave space for owner memory and observations. Continuations repeat the original owner task and bound prior tool outputs. Nothing creates a duplicate memory/LLM stack.

Dependency review: sharp is overridden to 0.35.5 under the pinned provider, removing the reported high-severity advisories. npm still reports ten moderate transitive advisories (including Jimp/file-type/nut-js and the existing gaxios/uuid chain). No forced provider downgrade or unrelated broad audit fix was applied. Upstream review remains relevant before using this on sensitive accounts.

Real account pairing/delivery, screenshots/vision coordinate quality, logged-in Chrome/Gmail/WhatsApp Desktop actions, and boot/sleep recovery require supervised owner acceptance. Automated tests do not establish 100% reliability, security or model accuracy. No live agent was replaced, account paired, real desktop captured/controlled or Task Scheduler entry created during verification.
