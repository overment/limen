---
opened: 2026-11-18
landed: 2026-11-18
---

# F973 · A finish from the job's own session ends a failed state, and the note check accepts a commit and a shortened path

## Outcome

A job that stopped on the model limit and then went on and called `finish` reads done, so `limen land` takes it and no stale failed or still-running wake follows. The final note check stops calling a proven line `not proven` when its evidence is a commit of the job or a path the worker shortened. Picks 1 and 2 of the review; the first is a defect that F970 made. Source: the second Alice complaints review (`~/Downloads/alice-complaints-review-2.html`), which Adam ordered built on 2026-11-18 at 12:00. The reviewed complaints are in `/Users/overment/playground/alice-app/alice/tmp/evidence/complaints-triage/complain-archive-2026-11-18.md`.

## Scope

- **Failed, then finished.** F970 has no way back from `failed`: `finalizeClean` returns when the state is already terminal, and the finish receipt (`session-ended`) comes too late. When the job's own engine session, still alive in its pane, calls `finish` after the job was recorded `failed` for a stop reason of the engine (a model limit is the seen case) or as `ended without finish`, the record becomes `done` with its receipt: `unfinished` goes, the note check runs as at any finish, `limen land` accepts it, `limen continue` and `status` say done, and the coordinator hears one done wake in place of more failed or still-running ones. A `finish` from any other session, a `stopped` job and a job whose branch already landed stay as they are.
- **A commit is proof.** In the note check (`src/job/task-note.ts`, `missingEvidence`), a backticked full or short commit id that resolves in the job's repository and that the job's branch holds counts as evidence, as a file that exists does.
- **A shortened path is proof when it is exact.** A backticked path with a short folder name of the worker's own (`EV/x.log`, `logs/x.log`) or an elision (`…/x.log`, `.../x.log`) counts when exactly one file under the job's evidence roots ends with the part after the short name; none or several stay not proven, and the line says which.
- **The first prompt says it.** The note instructions say: each proven line names its own evidence in backticks as a full path or a command; no short folder name, no `…`, no "the logs above".

## Out of scope

- A new job state. A change of who is woken (F970 holds). Evidence named with no backticks at all: it stays not proven.

## Acceptance

- Tests, each red on the old code: a hosted job recorded `failed` for an engine stop reason whose own session then calls finish reads `done`, lands, and wakes once as done; a finish from another session changes nothing.
- Note check tests: a line whose only evidence is a commit on the job's branch is proven and a commit the branch does not hold is not; `EV/a.log` with one match is proven, with two matches or none it is not.
- `npx tsc --noEmit`, `npx biome check --error-on-warnings .`, `node --test test/structure.test.ts` and `npm run check` pass; `test/` stays within its 3,500 lines.

## Notes

A second agent reviews this change before it lands: every coordinator on the seat runs it the moment it lands.
