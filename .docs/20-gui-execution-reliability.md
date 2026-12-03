# 20 · GUI Execution Reliability — 2026-12-04

## Why this exists

The first live desktop run failed in a way that no amount of prompt engineering
would fix. Asked to type into Notepad, the model:

1. invented coordinate `[300, 300]` instead of calling `locateOnScreen`,
2. narrated an assumption — *"Since the coordinates are not provided, I will
   assume the click on the text area was successful"*,
3. printed `[TOOL: ...]` markers for a click and a type,
4. and claimed **"Done! I typed ..."** for actions that never executed.

Nothing ran. The screenshots proved it: two capture artifacts, zero input calls.
The lesson is structural: **a model is a proposal source, not an enforcement
layer.** Control now lives in the runtime.

## Who decides what

| Layer | Responsibility | Trust |
|---|---|---|
| Gemma | plan the task, choose a tool | untrusted |
| LFM3-VL | locate ONE named control | untrusted output, validated |
| Runtime gates | provenance, policy, state, evidence | authoritative |
| computer-use-mcp | execute the authorized action | executes only what it is given |
| Completion gate | decide whether success may be claimed | authoritative |

## The five runtime gates

### 1. Coordinate provenance — `src/computer/grounding.ts`

A planner never supplies pixels. It names a control; the runtime issues a record:

```ts
{ id, captureId, windowId, target, x, y, width, height,
  coordinateSpace: "capturePixels", createdAt, expiresAt, consumed }
```

Refused by construction:

| Attempt | Result |
|---|---|
| pointer action with no `groundingId` | refused before any native call |
| invented `groundingId` | `unknown` |
| id from a previous screenshot | `stale-capture` |
| id for another window | `wrong-window` |
| expired record | `expired` |
| replaying a used record | `consumed` |
| a point outside the capture | refused at issue time |
| calling with a coordinate that disagrees with the record | refused as altered |

Records are **single-use** and are retired by a new capture, any input, or a
window change. The resolved point is *returned* by `inputGuard`, never written
into the frozen approved arguments — an earlier attempt to write it there threw
`object is not extensible`.

### 2. Execution state machine — `src/computer/ledger.ts`

```
PROPOSED → AWAITING_APPROVAL → AUTHORIZED → EXECUTED → VERIFIED
                ↘ FAILED / CANCELLED
```

Illegal transitions throw. `AUTHORIZED` is explicitly **not** success: an action
that was approved but never executed blocks a completion claim.

Crucially, a model's `[TOOL: ...]` text never creates an entry. Only the runtime
creates and advances entries, and only real tool results move them to
`EXECUTED`.

### 3. Approval policy — `src/computer/policy.ts`

Decided from **trusted metadata** (tool name + known action set), never from
model arguments:

| Operation | Policy |
|---|---|
| screenshot, cursor, window inspect, control find | automatic |
| app launch, invoked UI control | approval required |
| file write/patch/delete, shell, send | approval required |
| unknown tool | treated as destructive |

`confirmBeforeAction` from the model is stripped and has no effect. It cannot
opt out of approval, and it can no longer force approval on a read-only
screenshot — that was wasting a prompt on every observation.

A GUI-only constraint (`"only by controlling the GUI"`, `"do not use file
tools"`) is detected and enforced: file, shell and document tools are refused
for that task, so the constraint cannot be bypassed by quietly writing a script.
`openApplication` stays allowed because opening the window is the work.

### 4. Window and document safety — `src/computer/window.ts`

The active window is resolved by the runtime through `GetForegroundWindow`, not
"the first child with a handle" (which returned Microsoft Store while File
Explorer was focused — a real bug found during verification).

A task is bound to a window id that includes the document name, so switching
documents inside one application invalidates earlier grounding. Typing is
refused when:

- the window has unsaved changes (`*task-2159.log`),
- the title names an existing document,
- the window cannot be identified,
- the window changed between approval and execution.

Only a brand-new untitled editor is assumed safe.

### 5. Evidence-required completion — `completionVerdict()`

A success claim requires the ledger to show executed **and** verified work.
Otherwise the runtime substitutes an honest message and reports which condition
failed: cancelled, failed, authorized-but-not-executed, executed-without-verification.

Two refinements found by the existing suites:

- a **retried** action is judged by its final attempt, so a recovered failure is
  not treated as a failure (the action key is fixed at proposal time);
- tools whose own response is authoritative (`runPowerShell` exit code, send
  receipts) verify themselves, while GUI changes need a fresh post-action
  screenshot.

## DOM-level control, not surface clicking

`scripts/ui-automation.ps1` + `src/computer/uiTools.ts` provide the
accessibility-tree path:

- `uiInspect` — active window identity, unsaved-changes marker, or one named
  control (read-only, never prompts)
- `uiAction` — `invoke` / `focus` / `setValue` on a control by name or
  automation id, **no pixel coordinates at all**

This is the right primitive for native Windows controls: it reports the real
automation result instead of inferring success from a click. Pixel grounding via
`locateOnScreen` remains for surfaces with no accessibility tree (canvas,
games, custom-drawn UI).

## Verification — actual results

All from the repository, run 2026-12-04:

| Suite | Result |
|---|---|
| `npm run check` (tsc) | pass, no errors |
| `orchestration:test` | 3 suites pass |
| `tools:test` | pass |
| `agent:test` | pass (incl. 22 computer-MCP fixtures) |
| `gui:test` | 20 assertions across 5 files pass |
| `skills:test` | pass |
| `cloud:test` | pass |
| `memory-test` | pass |

Mandatory cases, all green in `scripts/gui-gates-test.ts` and `narration-recovery-test.ts`:

| Requirement | Assertion |
|---|---|
| fabricated coordinates rejected | pointer action without a record fails |
| fabricated grounding ids rejected | `unknown` |
| stale screenshots invalidate actions | `stale-capture` |
| double scaling prevented | one conversion; pixel reports pass through |
| cancelled/denied never execute | `CANCELLED` blocks pending input |
| read-only does not prompt | `requiresConfirmation(get_screenshot)` is false |
| narration cannot change state | fenced `[TOOL: ...]` executes nothing |
| completion without verification rejected | `verdict.ok === false` |
| wrong active window invalidates input | window id mismatch refused |
| unsaved documents untouched | dirty window refused |
| failed verification triggers bounded recovery | at most one retry |
| GUI-only cannot be bypassed | file/shell tools refused |

## Remaining limitations (stated plainly)

1. **Grounding accuracy is still the measurement from three controls plus
   synthetic windows.** 3/3 at 1920×1080 within 4 px, 2/3 in an earlier fixture,
   one 64 px miss. There is no 100-case benchmark yet.
2. **`uiAction` has not been executed against a real application.** The helper's
   read path (`activeWindow`, control enumeration) is verified live; `invoke`
   and `setValue` are covered by fixtures only.
3. **No live end-to-end GUI workflow has passed yet.** The previous attempt
   ended in invented coordinates — which is exactly what these gates now block,
   but the run itself remains to be redone.
4. **The semantic completion check is per-action, not per-goal.** The ledger can
   prove "an action executed and was observed"; it cannot prove the owner's
   intent was fully met. A verified task may still be incomplete in substance.
5. **No macOS/Linux path.** UI Automation is Windows-only.
6. **Window identity relies on titles.** Two documents with the same title in the
   same app are not distinguished.
7. **Screenshots remain sensitive.** They are bounded, stored privately under
   `data/computer-artifacts/`, and never exposed to another recipient, but they
   do contain whatever was on screen.

## What is deliberately not done

WhatsApp pairing and the PM2 cutover are postponed until these gates survive a
live GUI workflow.
