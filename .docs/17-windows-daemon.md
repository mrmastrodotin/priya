# Windows background execution

The current MCP/YES-NO/local-perception integration supersedes the earlier native-backend defaults below: see [18-local-windows-agent.md](18-local-windows-agent.md). PM2 commands and Windows startup guidance remain applicable.

Priya uses its existing Node/TypeScript runtime, not an agent framework. The single `personal-agent` process is configured in the repository-root `ecosystem.config.cjs`; the gateway config forwards to it. SQLite, reminders, and WhatsApp credentials are singleton state, so do not use cluster mode or start a second gateway on the same data directory.

## Manual first start

Requires Node 24 with `node:sqlite`, gateway dependencies, and the existing local Ollama setup. PM2 and `tsx` are production dependencies. Run from the repository:

```powershell
npm --prefix apps/gateway install --legacy-peer-deps
$env:PM2_HOME = Join-Path $env:LOCALAPPDATA 'Priya/pm2'
npm --prefix apps/gateway run daemon:start
npm --prefix apps/gateway run daemon:logs
```

The configured entry is `apps/gateway/src/index.ts`, launched by Node with the absolute local `tsx` loader, without `npm.cmd` wrapping or watch mode. Working directory is the gateway. Stdout/stderr go to `logs/agent-out.log` and `logs/agent-error.log`. Restart delay is 3 seconds, with at most ten unstable restarts. After the restart cap, inspect the logs and explicitly restart the process; PM2 does not promise endless crash retries.

Do not start this alongside a foreground/live gateway. First deliberately stop the old instance after deciding to cut over. This implementation's verification did not stop or replace the existing live agent.

Optional account setup stays manual and outside PM2:

```powershell
npm --prefix apps/gateway run gmail:auth
npm --prefix apps/gateway run whatsapp:connect
```

The pairing QR must stay in an interactive terminal, never daemon logs. Configure flags and credentials locally; startup never opens an account login. Baileys is unofficial and account restrictions remain possible.

## Process control and health

```powershell
npm --prefix apps/gateway run daemon:stop
powershell.exe -NoProfile -File apps/gateway/scripts/windows-daemon.ps1 -Action Save
powershell.exe -NoProfile -File apps/gateway/scripts/windows-daemon.ps1 -Action Resurrect
```

Use the same explicit `PM2_HOME` and Windows account for every command. The helper defaults to `%LOCALAPPDATA%/Priya/pm2`; plain npm PM2 commands otherwise use PM2's normal default, so set `PM2_HOME` first rather than mixing homes.

In the authenticated owner's WhatsApp self-chat:

- `/health`: uptime, RSS/heap memory, safe feature flags, main/WAL/SHM database sizes, and bridge status. It does not send environment secrets or file contents.
- `/restart`: sends `Restarting agent...`, records the command, then shuts down outside the inbound queue and exits 0. PM2 respawns after the configured 3-second delay. Without PM2 it simply exits.
- `YES`: approves only the single current self-codebase file proposal, directly authored by the owner. Quoted text, attachments, OCR, stale queued replies, browser confirmation, or repeated replies do not approve it.
- `confirm send <id>`: preserves exact-preview approval for other prepared actions.

Shutdown handles SIGINT/SIGTERM and PM2's Windows IPC `shutdown` message. Cleanup is bounded (8 seconds, PM2 hard kill after 12), clears approvals/timers, stops background workers, closes transports and SQLite. Fatal process exceptions exit nonzero instead of retaining an uncertain runtime. Individual tool errors return clean results without killing the gateway.

## Flags and tool contracts

`src/tools/index.ts` imports the module families and registers only enabled tools. `src/tools/registry.ts` owns definitions, parsing, safety boundaries and deadlines, avoiding circular imports. The old `src/tools.ts` is a forwarding compatibility entry.

| Flag | Default | Tools |
|---|---|---|
| `MEMORY_TOOLS_ENABLED` | true | `search_memory`, using the existing local fact store |
| `FILES_ENABLED` | true | `create_doc`, `writeOrEditFile`, `patchFile`, `copyOrMoveFile` |
| `TERMINAL_ENABLED` | false | `terminal_exec` |
| `COMPUTER_USE_ENABLED` | false | `computer_status`, `computer_screenshot`, `computer_inspect`, `computer_click`, `computer_type`, `computer_key` |
| `WHATSAPP_ENABLED` | true | legacy `send_whatsapp`; file preview when the bridge is enabled |
| `GMAIL_ENABLED` | false | existing Gmail search and send previews |

`WHATSAPP_BRIDGE_ENABLED` remains a separate opt-in account bridge flag. `TOOL_TIMEOUT_MS` defaults to 60000; terminal subprocess deadline defaults to `TERMINAL_TIMEOUT_MS=30000`. Changes require a deliberate restart. Passive whole-library recall is unchanged by the tool-only memory flag.

File writes take `{filePath, content}`. Patches take `{filePath, oldText, newText}` with exactly one match. Copy/move takes `{sourcePath, targetPath, move?:boolean}`. Only bounded regular local files are supported. Self-protection checks both current working directory and repository root, including a move's source. Paths, ancestors, identity and bytes are inspected/revalidated; symlinks/junctions, credential paths and unsafe Windows path forms are refused. `create_doc` retains the narrow generated-artifact exception inside controlled exports, using unique names rather than overwriting existing documents. General filesystem operations are not a hostile concurrent-filesystem sandbox; validation reduces path races but cannot make OS path operations atomic against a privileged external attacker.

Terminal execution takes an absolute `.exe`/`.com` plus an argument array, optional absolute cwd and timeout. No implicit PATH resolution or `.cmd` shell wrapper. For PowerShell, explicitly name its absolute executable and reviewed arguments. Child environment uses a small allowlist and excludes common secret/injection variables; output is bounded and controls stripped. Cancellation terminates the owned Windows process tree. Shell/interpreter code requires explicit approval and has broad permissions: it can bypass file-helper guards, as can GUI input. Review the full command before approving.

The Windows computer helper is a fixed local PowerShell/.NET script, receiving JSON via stdin, without generated PowerShell source. Screenshot and UI inspection also require approval because they can expose private content. Captures stay in `data/computer-artifacts`, at most 1920×1080 and 8 MiB, with newest-20/24-hour managed-file retention applied on capture. UI text is untrusted evidence. No cloud upload or automatic vision-model change occurs; the current chat model may only receive artifact paths, not image perception. Click/type/key targets are the current foreground desktop, which can change after preview. An active unlocked interactive Windows session is required; session 0, lock, and unattended service desktops fail closed.

A registry timeout cancels cooperative work; it cannot preempt a blocking synchronous JavaScript function or guarantee that an external provider stopped a side effect. Never automatically retry ambiguous sends or actions.

## Reboot persistence, explicitly configured by you

`pm2 save` saves a process list; it does not install Windows startup. No Task Scheduler task or service is registered by these scripts.

For interactive desktop use, manually create a Task Scheduler task:

1. Use the same Windows account; trigger **At log on**.
2. Select **Run only when user is logged on** for desktop controls. Avoid unnecessary elevation.
3. Program: absolute `powershell.exe` path.
4. Arguments: `-NoProfile -File "D:\priya\apps\gateway\scripts\windows-daemon.ps1" -Action Resurrect` (adjust for your checkout).
5. Start in: your repository root. Set the same `PM2_HOME` through the account environment or wrapper.
6. Disallow simultaneous task instances; manually test after saving the PM2 list.

For chat-only operation before login, choose a deliberate service/scheduled-task account arrangement with the correct profile, environment, and permissions; native computer tools will be unavailable there. Ollama and the Python voice service need their own startup configuration. PM2 manages only the gateway here.

Sleep, hibernation, disconnected networks, model/service downtime, Windows updates and power loss prevent availability. Adjust power settings yourself if the laptop must stay awake. PM2 recovers process failures, not those conditions. Boot/login and real account delivery still need manual acceptance tests.

## Logs and maintenance

Logs may include existing chat/reminder diagnostics. Keep repository/data/PM2-home ACLs restricted to the owning account; `.gitignore` is not access control. Do not upload daemon logs casually.

```powershell
powershell.exe -NoProfile -File apps/gateway/scripts/windows-daemon.ps1 -Action TrimLogs -LogLimitMiB 20
```

This manual helper truncates only the two known agent log files when over the cap. Review/archive privately first if needed. It is not automatically scheduled; configure periodic execution yourself or use an explicitly chosen rotation solution. Review both root logs and `PM2_HOME` daemon logs. Backups of Priya memory do not automatically back up Gmail/WhatsApp credentials.

## Isolated verification

```powershell
npm --prefix apps/gateway run check
npm --prefix apps/gateway run tools:test
npm --prefix apps/gateway run messaging:test
npm --prefix apps/gateway run memory-test
npm --prefix apps/gateway run rich-test
npm --prefix apps/gateway run live-test
npm --prefix apps/gateway run runtime:test
npm --prefix apps/gateway run pm2:test
```

Tests use mocks/temp data. The PM2 test uses a private temporary `PM2_HOME`, a unique fixture name and no gateway/listening port; it verifies actual tsx startup, PID-changing restart, crash respawn, clean exit-0 respawn, IPC stop, and logs, then kills only that private daemon. It never uses the default/live PM2 home. Native helper verification compiles and checks status only, with no real screenshot, application inspection or input. Live WhatsApp, computer actions, Task Scheduler startup and reboot recovery are not claimed verified.

### Verified in this implementation (2026-11-16)

Backend and UI TypeScript checks passed. Tool/file/runtime tests passed, including 17 Windows-action checks, mocked owner-only commands, expiry/replay/path guards and subprocess cancellation. Messaging passed 7 Gmail tests, 15 bridge groups, 13 media tests and 3 channel tests. Memory regression passed 9 storage groups, 87 ingestion checks, 20 review/research/backup checks and 24 retrieval/prompt checks. Rich-chat and live-data offline suites passed.

The actual gateway started with private temporary SQLite, disabled account/network integrations, and a fresh loopback port, then exited 0 on IPC shutdown. The private PM2 fixture verified TypeScript-loader startup, explicit restart, crash recovery, exit-0 respawn, IPC stop and logs. Early fixture failures exposed log suffixing and Windows loader-path handling; both were fixed (`merge_logs:true` and a `file:` loader URL) and the final fixture passed.

npm audit reports two moderate transitive advisories (`gaxios` and its nested `uuid`, GHSA-w5hq-g745-h8pq). No unrelated automatic audit upgrade was applied. No live process was stopped, accounts paired, desktop content captured/input sent, or Windows startup entries registered.
