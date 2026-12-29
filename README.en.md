# DSH Butler · dsh-dazongguan

[简体中文](README.md) | **English**

> Latest release: **v0.3.0** (2026-12-29) · [GitHub Release](https://github.com/tanson515/dsh-dazongguan/releases/tag/v0.3.0) · [npm dsh-dazongguan@0.3.0](https://www.npmjs.com/package/dsh-dazongguan/v/0.3.0)

**DSH Butler** turns DeepSeek Harness (DSH) into a Jarvis-style autonomous agent that coordinates other agents and their work. It brings your local DSH, opencode, Hermes and Antigravity agents under one roof: it learns how you work and who is responsible for what, then patrols, dispatches, resumes, follows up and verifies work on a schedule, backed by a task board, project timeline and task dossiers. It handles coordination, organization and verification; the actual work is still done by the individual agents.

## What it does

| Capability | Description |
| --- | --- |
| Task board & project timeline | Groups tasks into In progress / Waiting for your decision / Paused / Ready for review / To do / Done, with collapsible groups. Each row shows notes, source, responsible agent, progress, next step, timeline and dossier. Done tasks can be archived individually or in bulk (data retained). |
| Task dossiers & “Getting to know you” | Incrementally reads local unarchived sessions to extract work items, long-term working habits and each agent's role. Work items are **owned by sessions (`sessionKeys`), not grouped by working directory**: different topics in one directory become separate items, a bound session only refreshes its own item, and legacy items without session evidence are frozen read-only history (progress sync no longer folds new sessions into them). New items reuse and bind an existing task when possible (no duplicate cards and no overwriting manual fields); auto-created cards never start as done; if the LLM fails, every unowned session falls back to its own item. Merge mode is configurable as `off/shadow/on`: default `shadow` only writes a preview and audit trail without changing visible items or creating cards; switching to `on` safely adopts unowned preview items without overwriting newer progress updates; archived sessions are removed from active item keys. Dossiers record origin, requirements, design, changes, completion criteria and sources. The task board stays authoritative for status and next steps. |
| Automatic patrols & follow-through | An hourly heartbeat re-checks paused tasks and flags stalled or overdue work. A task runtime uses allowlisted read-only probes (Python modules / local HTTP/TCP / files / manual check) to test resume conditions and, when met, resumes the task and creates a work order. Due work immediately wakes the heartbeat instead of waiting for the hour. |
| Daytime progress sync | Every 5 minutes it incrementally reviews changed sessions (10-minute cooldown, at most 8 sessions per round, zero LLM calls when nothing changed) and writes progress, status and next step to the task board. Automatic completion only sets “Ready for review” — never done — and paused, reviewed or manually edited tasks are left alone. |
| Session discovery & missed-work safeguards | Every 5 minutes it scans all DSH workspaces, opencode and Hermes for sessions created, renamed, updated with new messages/activity, or newly completed today, using real event times and message counts rather than file mtime alone. Evidence, unlinked sessions and unreadable sources (blind spots) become a fixed input to the Butler and an audit record; every unlinked session must be explained as a new task, an existing task, or a deliberate no-card decision. Confirmed no-card sessions can be recorded with `dazongguan_task action=no_card` and a reason (audited, no hourly repetition); forcibly stopped sessions with no closing turn record are labeled “unfinished / possibly interrupted” instead of “running”. A new session in the same workspace is no longer folded into an old task, and old sessions or results older than 24 hours are not reported again. Tasks can bind their source session via `sessionId`/`sessionIds`. |
| Execution health | Every heartbeat includes measured execution results: real turn/end success and failure counts, failure rate, error reasons and the latest failure over the past 72 hours and today, plus trigger counts and system-failure audit counts. Scheduler invocations do not count as successful execution, and self-assessments must cite the measured numbers. |
| Nightly maintenance & task reconciliation | At 04:00 by default, one background job runs incremental insight → experience review → worth-doing review; stages with no new data are skipped, and failures/timeouts retry with backoff inside the 8-hour catch-up window. Around 03:00 a nightly task reconciliation checks every unarchived task, corrects drift and recovers missing items; automation is frozen while it runs. |
| Multi-agent dispatch | `dazongguan_dispatch` sends work to DSH / opencode / Hermes / Antigravity (CLI and desktop). The same task must resume the original responsible agent's original session: with `existingTaskId` the tool automatically reuses the session recorded on the task; a wrong session or reassignment to another agent is rejected. For DSH, omitting `session` is rejected by default, and `action=sessions agent=dsh` lists recent DSH sessions from the insight index (including long-lived maintainer sessions; archived sessions excluded); creating a new session requires explicit `newSession:true` + `cwd` with a handover summary/files in the message. Replies clearly distinguish “resumed original session” from “⚠ new session (not a resume)”. Results attach to existing board tasks without duplicate cards and are tracked automatically. For an explicit `newSession:true` dispatch, the newly created session id is written back automatically by task tracking (for DSH headless, matched from the session log by dispatch time + cwd + first-message hash), updating `dispatchSession`, clearing `pendingSessionBind`, and auditing `dispatch_session_bound`. |
| Watches & proactive suggestions | A dedicated Watches page configures topics, sources, reporting conditions and frequency; due watches create a check task and record the result. Each round reconciles watches with DSH schedules for the same topic: when both are active it flags the duplicate and recommends keeping the DSH schedule; when a linked DSH schedule disappears or expires, the watch is paused automatically; when a watch is paused but a matching schedule is still active, it raises a reverse reminder. Findings worth doing enter proactive review with three initiative levels: Ask first / Research first / Act on it; external side effects still ask for your confirmation. |
| Failure alerts & inbox hygiene | When any agent has ≥3 unique failed/abnormally ended sessions within 30 minutes, one high-priority alert per agent is raised (bypassing per-item noise filtering, 30-minute per-agent cooldown). Delivered events still unconfirmed after 24 hours auto-archive, and watch-check tasks over 24 hours without a record produce one reminder. |
| Session handoff & rollover | At a context-pressure threshold or on request, once the old session is idle a fresh Butler session is created: the hand-off prompt is delivered first, then the switch happens. The old session is archived (never deleted); unread events and tasks continue, and interrupted handoffs recover after restart. |
| Experience learning (shared-memory) | Reusable working methods are written to shared-memory (personal/local library by default); task state, user habits, credentials and private data stay inside DSH Butler. Low-confidence and retired cards are never injected, at most one card per task is used, and internal experience cards still work when shared-memory is unavailable. |
| Data backup & category restore | Off by default. Turning it on runs a full backup immediately, then daily increments: 1 MiB content-chunk deduplication, consistent SQLite `VACUUM INTO` snapshots, and credentials stored locally in a folder readable only by the current Windows user. Restore any selection of DSH Butler data / DSH / opencode / Hermes / Mnemon: a safety backup of live state runs first, a detached helper stops the DSH process tree, restores and verifies files, and rolls back on failure. Automatic restart supports Windows Desktop only. Old backups are never auto-deleted. |
| Bilingual panel | Settings, task board, “Getting to know you”, watchers, triggers, run log and configuration surfaces, including nightly-maintenance, progress, proactive-suggestion and backup/restore cards that refresh automatically while background jobs run. |

| Card & checklist replies | Formal reports default to “one-sentence conclusion + key cards + a short checklist”: decisions, issues and other key items use `dzg-card` fences that the DSH chat UI renders as cards with status accents, labels and option chips; remaining states are short one-line bullets, with full tables and details kept in the task board. The first “Getting to know you” report also uses cards + checklists; casual chat stays short and tables are used only when explicitly requested. |

## Delegation rule

Work on the same task or project must return to the **original responsible agent's original session**: check `dazongguan_dispatch action=agents` for ownership, then `dazongguan_dispatch action=sessions agent=<agent>` to identify the session (for DSH this lists recent sessions with title/workspace/id from the insight index). When sending with `existingTaskId`, the tool automatically reuses the original session recorded on the task (`dispatchSession`/`sessionId`/`sessionIds`/`sessionKeys`); no need to copy it manually. A wrong session or reassigning an existing task to another agent is rejected. **For DSH, omitting `session` is rejected by default** (otherwise a new hidden headless session is created outside the original conversation). Only when the original session is genuinely too long/unavailable, or the user explicitly asks, may you create a new session on the same agent: pass explicit `newSession:true` + `cwd` and include the task summary, project directory, existing documents and acceptance criteria. Brand-new tasks choose an agent by matching skills to the job. If a reply shows “⚠ new session (not a resume)”, verify it was not misrouted.

## Installation & requirements

- Install from the DSH plugin manager / marketplace, or directly:
  - `dsh plugin --profile <profile> add dsh-dazongguan`
  - `dsh plugin --profile <profile> add github:tanson515/dsh-dazongguan`
- Bundled dependencies `@tanson515/agent-mesh` (`^0.2.2`, multi-agent dispatch) and `dsh-shared-memory` (`^1.4.0`, shared experience) are installed with DSH Butler and managed automatically: missing → install bundled version; older → update; newer or equal → keep the user's copy; explicitly disabled → respect it. When a tool is missing, only its capability degrades; task board and patrols keep working.
- Runtime: DSH **0.3.0-rc.1 and above** (`engines.dsh >=0.3.0-rc.1 <0.5.0-0`, compatible with DSH 0.3.x and workspace v3 in 0.4.0-rc.1+); Node.js ≥ 22.15; automatic restore-and-restart supports Windows DSH Desktop, other hosts require a manual restart.
- Compatibility: verified on DSH 0.3.0-rc.5. The 0.4 adaptation is based on the official types, source and upgrade guide and covered by 0.4-shaped test fixtures; before upgrading from 0.3 to 0.4, back up `workspace.json` and `schedule.json` (0.4 upgrades the workspace store one way to v3).

## Data, privacy & security

- Data directory: `%DSH_HOME%\dazongguan\` (default `C:\Users\<you>\.dsh\dazongguan`) holds `settings.json`, `triggers.json`, `events.json`, `tasks.json`, `ledger.json`, `habits.json`, `dossiers.json`, `watches.json`, `suggestions.json`, `state.json`, `audit.jsonl` and more. Critical writes are atomic; corrupt JSON is kept as `.corrupt-<ts>`.
- Only local unarchived sessions (DSH / opencode / Hermes) are read. Agent data backup is off by default, stays local, never uploads and never calls an LLM. Credentials are backed up as ordinary local files; their contents never appear in logs, audits or chats.
- On first creation, the backup directory's Windows ACL grants access only to the current user; the directory is configurable in Settings. Old snapshots and objects are never deleted automatically.
- One-click restore is confirmed only from Settings (never triggered automatically by a tool) and always takes a fresh safety backup first; any failure rolls back automatically.

## Tools

- `dazongguan_task`: task board CRUD, pause/resume conditions, read-only probes, completion verification and archiving.
- `dazongguan_dossier`: read/write task dossiers; `dazongguan_insight`: view the insight ledger; `dazongguan_work`: task-runtime work items.
- `dazongguan_dispatch`: cross-agent dispatch, resume, ownership and results; `dazongguan_session`: Butler session rollover and status.
- `dazongguan_watch` / `dazongguan_suggestions` / `dazongguan_prefs`: watches, proactive suggestions and Butler settings.
- `dazongguan_reconcile`: nightly reconciliation and missing-item review; `dazongguan_backup`: backup status/list/run.
- `dazongguan_help topic=<tool>`: full instructions on demand while keeping resident tool schemas concise.

## Development & testing

```powershell
pnpm install        # dev dependencies for render tests: jsdom / react / react-dom
npm test            # 23 suites: smoke / task-runtime / nightly / session-rollover / engine / session-flow / insight / watch / sync / client-smoke / mesh / render / backup / experience / maintenance / progress / workspace-compat / cards / alerts / tool-deps / discovery / session-merge / dispatch-route
```

- The project uses no third-party runtime dependencies (Node built-ins and DSH host services only); bundled tools carry their own dependencies as noted above.
- For local development, a linked plugin can be hot-reloaded. See [docs/DETAIL.md](docs/DETAIL.md) for detailed behavior and [CHANGELOG.md](CHANGELOG.md) for the full change history.

## Panel

DSH plugin manager → DSH Butler:

- **Tasks**: project timeline with collapsible groups, notes, source badges, responsible agent, progress, timeline and dossiers.
- **Getting to know you**: user habits (category, confidence, evidence), agent overview and insight work items.
- **Watches**: topic / where to look / reporting condition / frequency, pause and last result.
- **Triggers**: built-in and custom scheduled rules, toggles and intervals.
- **Run log**: recent audit events.
- **Settings**: master switch, model and budget, stall threshold, nightly-maintenance card, agent data backup and per-category restore.

## Release highlights

- **0.3.0 (2026-12-29)**: DSH 0.4 compatibility (workspace v3 adaptation; `engines.dsh >=0.3.0-rc.1 <0.5.0-0`); daytime incremental progress sync; per-agent aggregate alerts for repeated session failures; automatic retry and self-healing for nightly maintenance, insight jobs and task reconciliation; automatic archive of stale events with resurrection protection; stale watch-check reminders; refinements to reporting style, onboarding, task-runtime probes, session handoff, nightly maintenance and backup/restore. 19 test suites.
- **0.2.2 (2026-12-27)**: experience learning via shared-memory, consolidated nightly maintenance, bundled tool version management and missing-tool degradation.
- **0.2.1 (2026-12-26)**: lossless on-demand tool help; bilingual README.
- **0.2.0 (2026-12-25)**: first public release: autonomous Butler, task board, multi-agent dispatch, watches/suggestions, backup and restore.

See [CHANGELOG.md](CHANGELOG.md) for full details.

## Document change log

- 2026-12-29: noted that `action=sessions agent=dsh` filters archived sessions and recorded that the three stray historical sessions were archived via host `workspaceRegistry.archiveSession` (logs kept, not deleted). Reason: user confirmed item 3 “archive them”.
- 2026-12-29: documented automatic write-back of the new session id for explicit `newSession:true` dispatches (tracking resolves mesh `result.sessionId` or DSH session log by time/cwd/first-message hash, writes `dispatchSession`/`continued`, clears `pendingSessionBind`, audits `dispatch_session_bound`); dispatch-route 8 checks, engine 55 checks. Reason: user confirmed item 2 (automatic write-back is required).
- 2026-12-29: synchronized the dispatch rules injected by `action=agents` with the anti-misdispatch safeguards (auto-resume the recorded session, DSH recent sessions from the insight index, explicit `newSession:true`+`cwd` required to create a new session, replies distinguish resume vs new), and added assertions in `test/dispatch-route.mjs`. Reason: the end-of-task review found stale "create a new session without session" guidance inside the agent directory that could still mislead dispatch.
- 2026-12-29: documented anti-misdispatch dispatch rules (existingTaskId auto-resumes the recorded original session; wrong session/cross-agent reassignment rejected; DSH without session rejected with an insight-index session list; explicit newSession:true+cwd required for a new session; replies clearly label resume vs new); updated test count to 23 suites. Reason: postmortem of the 17:47–17:57 incident where missing session parameters created stray DSH sessions.
- 2026-12-29: documented safe shadow→on adoption (adopt preview items/refresh without overwriting progress updates), archived-key cleanup, and progress safeguards (no folding into evidence-free old items, deduplication for title-matched tasks, frozen protection); synced self-check counts (session-merge 9, progress 16). Reason: comprehensive self-check found and fixed shadow-switch gaps, archive-triggered full rescans, progress compatibility binding and duplicate-card issues.
- 2026-12-29: documented session-scoped “Getting to know you” merging (schema v2 ownership, legacy/frozen read-only history, task reuse/deduplication, no auto-done, default shadow mode and rollback switch); updated test count to 22 suites. Reason: the user confirmed the session-scoped plan with “可以按推荐来”.
- 2026-12-29: documented the status wording for unfinished/forcibly stopped sessions (no turn/end is shown as “unfinished / possibly interrupted”) and the verified no-card registry (`dazongguan_task action=no_card`, reasons audited, no hourly repetition). Reason: a live check found mis-opened temporary sessions shown as running and repeatedly listed as unlinked.
- 2026-12-29: formal replies now use cards + checklists (real `dzg-card` fences rendered as cards in DSH chat) and the first “Getting to know you” report follows the same style; added capability notes and updated test count to 20 suites. Reason: feedback that large tables were hard to read; the user chose “checklists first, then real cards” covering all formal replies and the first learning report.
- 2026-12-29: documented unreleased reliability fixes: mandatory discovery of today’s new/changed sessions across all workspaces (real event times, audit, blind spots, fixed Butler input), no more folding new sessions into old tasks by workspace alone, watch ↔ DSH schedule reconciliation, measured execution health, and 24-hour freshness filtering for results; test count updated to 21 suites. This note does not announce a new release.
- 2026-12-29: rewrote the Chinese and English READMEs as user-facing product documentation, removing internal forms of address, conversational debugging notes and development codes, and adding the 0.3.0 release and DSH 0.4 compatibility information. Reason: feedback that the public README contained too much internal address and process narration, unsuitable for GitHub / npm / marketplace; cleaned up alongside the 0.3.0 release.
