# 13 · Minimal chat UI

Updated 2026-11-16. Owner direction: a clean chat-first interface, inspired by the supplied composer's interaction structure only—not its colours. Dashboard stays secondary; no quick-action grids, navigation tabs or standalone upload panels.

## Main chat

- Local Segoe UI Variable / Aptos / system-sans font stack, without remote fonts.
- A small wordmark and overflow menu containing Dashboard only. Use the optional **“start fresh”** chat command to clear conversation context; there is no New conversation button.
- One auto-growing composer: **+** uploads through the existing document pipeline, an empty draft shows **voice**, typed text shows **send**, and recording shows **finish recording**.
- A fresh chat shows only “Hello, I’m Priya.” with the composer directly underneath, centred as a group. The first message moves the composer to the bottom; “start fresh” restores the centred greeting.
- The composer uses a low-contrast surface and transparent border. Focus does not light up the container; a muted keyboard-focus outline remains on the textarea. No suggested prompts, quiz buttons, menu telemetry or per-reply metrics.
- Attachments appear as compact reading/success/error notices inside the composer. Closing the notice does not delete the saved document or clear its active context.
- Existing text and voice transports are preserved. This is not the hands-free V2V upgrade.
- No sidebar, bottom tabs, suggestion grid or per-reply timing metrics.

## Dashboard and memory

- Full-window overview with safe-area padding.
- Active-document and next-reminder labels are grouped with their values: two columns on wider screens, one column on phones.
- Facts, Diary, Research, Documents and Reminders are collapsed sections. Each entry has a short headline; full text, metadata and management controls appear on expansion.
- Fact creation is nested inside Facts. Uploads remain in the chat composer, not the dashboard.
- Read-only Settings & connection sits at the bottom. No credential/configuration editor is introduced.
- Restrained charcoal surfaces, one teal accent, visible keyboard focus and state-linked chevrons. Reduced-motion disables disclosure transitions.
- `/memory` and `/memory.html` redirect to `/dashboard`; section fragments remain compatible.

## Request lifecycle

The gateway delivers one terminal event per accepted request, after request work and any reply TTS completes. Background memory notices do not unlock the composer. Concurrent requests receive a nonfatal busy rejection. The exact **“start fresh”** command (text or transcribed voice) resets working context, quiz flags and extraction-enabled state without deleting stored memory; it is rejected while a request is processing.

## Verification and limits

- TypeScript compilation passes.
- `npm run ui-test` passes: command terminal events, reset busy guard, chat completion and voice/TTS ordering, using isolated fixtures.
- Both page scripts parse and their static element IDs are unique.
- Browser checks confirmed compact disclosures, font selection, 44px composer controls, fixture chat response and no phone overflow. Final dashboard checks confirmed full desktop width, grouped overview values and no overflow at 375px.
- Browser locator clicks were unreliable in this host; some interaction checks used direct page event invocation. Native file chooser, actual microphone permission/recording, physical mobile keyboard and assistive-technology testing were not verified by these checks.
- The fixture preview at port 4310 is development-only; the live app remains at port 3000. No personal memory records were changed for the UI tests.
