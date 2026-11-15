---
touches:
  - limen.commands
  - limen.sessions.guidance
  - limen.sessions.wake
  - limen.sessions.worker
opened: 2026-11-15
landed: 2026-11-15
---

# F963 · Every Limen agent may log a real complaint about the system to spec/complain.md before it ends

## Outcome

Adam, 2026-11-15 19:24 Warsaw: "i want limen to inject a hook that will make agents before session ends decide wether to fill spec/complain.md with whatever they hate or dislike about the system, with tag #limen #[project-name] … with the info about session id. make this right". Each Limen job and each coordinator gets one step before it ends. It decides if it has a real complaint about Limen, the project, the tools, the docs or the workflow. If yes, `limen complain "<sentence>"` appends one line to `spec/complain.md` in the plant root; if no, nothing is written.

## Scope

- Line format, append only: `- 2026-11-15 19:31 Europe/Warsaw · session <id> · #limen #<project-name> · <one plain sentence>`. A new file starts with `# Complaints`.
- Project name: the folder name of the plant root (`LIMEN_CONTEXT_ROOT`, else the Limen root of the current folder, as `limen ticket` finds it), the value the finish webhook already sends as `plant`. Session id: `PI_SESSION_ID`, which Pi's bash tool exports to every command. Time: the seat's local minute and IANA zone.
- Parallel writers never mix or lose lines, and never write two titles.
- One text, from the task-note code: jobs get it inside the existing once-per-job note check before `finish`; coordinators get it through the same `agent_before_settle` continuation.

**The coordinator moment.** A coordinator ends by an owner action: `/quit`, Ctrl+C twice, Ctrl+D, a closed pane, `/new`, `/resume` or `/fork`. Pi 1.5.0 handles these before any extension command and then emits only `session_shutdown`, where no model turn can run. The last moment a coordinator acts on its own is the end of its delegated work: the run that started with a Limen job wake and ends with no running job the coordinator owns. The step goes there, so owner questions, stall wakes and runs with a job still running get none. Rejected: every turn end (Adam said no); a hidden model call or headless `pi` at shutdown (not visible, a second mechanism, cut by SIGHUP); cancelling `/new` once (costs Adam a second `/new`); an idle timer (starts turns in Adam's panes).

## Out of scope

- A coordinator that starts no job gets no step: its session has no end it can act in.
- Reading or acting on the complaints, and committing `spec/complain.md`: Adam decides.
- Plant loaders (`.pi/extensions/limen.ts`): they already load the wake hook, so no plant file changes.

## Acceptance

- `limen complain "a" "b"` from a job worktree appends two lines in the exact format to the plant root's `spec/complain.md`; without `PI_SESSION_ID` or with an empty sentence it writes nothing and exits 1.
- 20 parallel writers to a missing file leave one title line and 20 whole lines.
- A job's note check (hosted `finish` answer and detached settle turn) names `limen complain` and says to write nothing without a real complaint; it is sent once per job.
- A coordinator gets the step once at the end of a wake run that leaves it no running job, and not after an owner run or while a job runs.
- A real hosted worker and a real coordinator in Herdr panes reach the step; the lines they write, or their choice to write none, are shown.
- `npm run check` passes in a clean worktree of the branch, with `test/` at most 3,500 lines.
