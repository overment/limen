---
opened: 2026-11-18
landed: 2026-11-18
---

# F974 · Closing a ticket keeps its links right, prune keeps a job folder that is in use, and a job folder is never a plant

## Outcome

A closed ticket no longer turns a plant's link check red, a finished job's worktree is not removed while a land check runs in it, and Limen stops taking a job worktree for a project of its own: a complaint or a question from a worktree lands in its plant, once. An open session learns in one line that Limen changed under it. Picks 3 (Limen half), 10 and 16 of the review. Source: the second Alice complaints review (`~/Downloads/alice-complaints-review-2.html`), which Adam ordered built on 2026-11-18 at 12:00. The reviewed complaints are in `/Users/overment/playground/alice-app/alice/tmp/evidence/complaints-triage/complain-archive-2026-11-18.md`.

## Scope

- **Close.** `closeTickets` (`src/project/lanes.ts`) moves `active/<ticket>` to `done/<month>/<ticket>`, one folder deeper. After the move it rewrites every relative Markdown link in the moved folder's `.md` files that resolved before the move so that it resolves to the same file after it. When the folder holds a `proof.md` that names no commit HEAD reaches, it adds one line with the full landed commit (the land's merge commit; HEAD for `limen ticket done`). Both ride in the close commit.
- **Prune.** A finished job's worktree stays while a process has its working directory inside it, or while a file in it (outside `node_modules` and `.git`) changed in the last hour. Prune says why it kept it. Alice coordinators run their land gate in the finished job's worktree; any spawn of any coordinator prunes.
- **A job folder is not a plant.** A checkout that is a linked Git worktree of a registered project, or that a job record names as its worktree, is never added to the seat's project list, and the list drops such entries the next time Limen writes it (about 25 stale `.alice-limen-worktrees/…` entries are there now). `limen complain`, `limen ask` and `limen asks` run in such a folder act on its plant; `limen asks` shows one question once.
- **Limen changed.** A session's wake hook notices that the hook files it loaded are older than the ones on disk and says once, in one line, that Limen changed and that `/reload` loads it.

## Out of scope

- Rewriting links in other tickets that point at the moved one (the plant's own sweep does that). Removing a kept worktree by age. A migration of the project list beyond dropping worktree entries.

## Acceptance

- Tests, each red on the old code: a ticket with a relative link to a series file and to a sibling ticket still resolves both after `limen ticket done`, in the close commit; a `proof.md` gets the landed commit once.
- Prune keeps a finished job's worktree while a child process stands in it and removes it after the process ends and the hour rule no longer holds (use an injected clock); the kept line names the reason.
- In a fixture seat: a linked worktree is not registered, a stale worktree entry is dropped at the next write, `complain` from a job worktree appends to the plant's file, and `asks` lists a ticket question once.
- The hook's one line shows once after a hook file changes on disk.
- `npx tsc --noEmit`, `npx biome check --error-on-warnings .`, `node --test test/structure.test.ts` and `npm run check` pass; `test/` stays within its 3,500 lines.

## Notes

F973 changes `src/job/task-note.ts`, `src/job/record.ts` and the finish path at the same time: stay out of them.
