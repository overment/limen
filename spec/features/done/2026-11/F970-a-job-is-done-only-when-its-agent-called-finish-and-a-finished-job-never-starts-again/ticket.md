---
touches:
  - limen.runtime.engine
  - limen.sessions.wake
  - limen.commands
opened: 2026-11-17
landed: 2026-11-17
---

# F970 · A job is done only when its agent called finish, and a finished job never starts again

## Outcome

Adam, 2026-11-17 13:00 Warsaw, on the second Alice complaints report (`~/Downloads/alice-complaints-review.html`): "Lets implement this". The state of a job is true. `done` means the agent finished its task. A job whose agent ended any other way reads `ended` and stands under "Needs a decision". A finished job never starts again, a report with no live owner fills nobody's context, and a coordinator can stop a hosted job. On Alice, 2026-11-17, a Herdr restart left ended jobs as `done`, restarted finished jobs (which then read `failed`), and sent about twenty old job reports into one busy coordinator until three of its replies to Adam failed.

## Scope

- Cause 1: the hosted supervisor and the wrapper finalize `done` whenever the engine exits without a failure reason (`src/runtime/supervisor.ts`, `src/runtime/wrapper.ts`). `done` needs the finish receipt (the agent called `finish`, `hook/finish.ts`). Any other clean exit is the new terminal state `ended`, shown by `jobs`, `status` (under "Needs a decision") and the wake text. `land` keeps its rule: only `done` lands.
- Cause 2: recovery starts a hosted job again after a Herdr restart (`src/runtime/recovery.ts`). A job in a terminal state is never launched again; a running job whose engine is gone becomes `ended`.
- Cause 3: the wake fallback (`hook/wake.ts`, `fallback`) sends a full completion report into any live coordinator session of the plant. A fallback delivers no report: the job stays in `limen status`, and a coordinator session gets at most one line per sweep that says how many finished jobs wait there. A job whose branch is already landed gives no wake at all.
- `limen stop` on a hosted job closes its Herdr pane through the Herdr integration and finalizes the job; it no longer answers "closing the tab ends it" (`src/commands/stop.ts`).
- The note check (`src/job/task-note.ts`) counts a file as proof when a passed bash call of the session wrote it by redirection, and looks for a relative path also in the job's kept evidence folder (`tmp/evidence` of the worktree, a link into the plant).
- `limen stop` on a record with no state file (a spawn cut off by its caller) finalizes it as failed and removes the half-made worktree; it does not fail with `ENOENT`.
- An advisory line reaches the coordinator once when a hosted job's model call gives no output for ten minutes (`silent` today shows only in `limen jobs`).

## Out of scope

- F777 (the Herdr tab icon) and F942 (wakes into a durable coordinator).
- The steering hook (F969 changes it now).

## Acceptance

- Tests in fixture plants: an engine that exits 0 with no finish receipt ends `ended`; with the receipt, `done`; `status` lists `ended` under "Needs a decision"; `land` refuses it.
- Recovery never relaunches a terminal job (a test that fails on the old code).
- A fallback wake puts no job report into a foreign session's messages, and a landed job gives none.
- `stop` on a hosted fixture job closes the pane (fake Herdr) and the job reads `stopped`; `stop` on a record without a state file ends clean.
- The note check passes a `proven` line that cites a log a passed call wrote with `>`.

## Notes

`test/` is at 3,339 of its 3,500 lines and four jobs add tests today: this ticket adds at most 40 net lines there. This ticket changes job states that every coordinator on this Mac reads: a second agent reviews it before it lands. It starts after F969 and F971 land.
