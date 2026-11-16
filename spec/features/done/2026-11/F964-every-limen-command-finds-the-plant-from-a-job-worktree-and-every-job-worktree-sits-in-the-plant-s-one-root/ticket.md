---
touches:
  - limen.cabinet.git
  - limen.commands
opened: 2026-11-16
landed: 2026-11-16
---

# F964 · Every limen command finds the plant from a job worktree, and every job worktree sits in the plant's one root

## Outcome

Adam, 2026-11-16 10:30 Warsaw, on the Alice complaints report (spec 5 of `alice/spec/features/complaints/`): "yes, make this right." A coordinator that runs as a job works in its own job worktree. From there `limen jobs`, `wait`, `steer`, `stop`, `land`, `diff` and `open` now find the plant's jobs, as `spawn` and `continue` already do. A job that such a coordinator spawns gets its worktree in the plant's one worktree root, so `limen prune` removes it after it ends.

## Scope

- Today Limen takes a job worktree for a plant of its own. `limenRoot(cwd)` (`src/project/git.ts`) returns `git rev-parse --show-toplevel`, and a worktree has no `.limen/jobs`, so every command but `spawn` and `continue` answers `no job matches`. Seen on Alice, 2026-11-16: `limen jobs <own id>` from a job worktree.
- `spawn` builds the worktree root from the spawner's checkout, so a child of a coordinator job lands in a nested root: `<plant parent>/.<plant>-limen-worktrees/.<coordinator worktree>-limen-worktrees/<child>`. `prune` lists one root per repository and skips dot entries, so it never visits a nested root. On Alice 46 finished worktrees in 16 nested roots stayed (about 190 GiB by `du`) until a hand cleanup on 2026-11-16.
- One rule, the one `spawn` and `continue` already use, now holds for every command: inside a job's own worktree, limen acts on the job's plant. "Own worktree" means that the job's environment names a job (`LIMEN_JOB`, `LIMEN_JOB_ID`, `LIMEN_CONTEXT_ROOT`) and that job's record in that plant names this checkout as its worktree. `limenRoot` applies the rule, so `jobs`, `wait`, `steer`, `stop`, `land`, `diff`, `open`, `status` and the rest resolve the same plant. The special cases in `spawn`, `continue` and `planning` go.
- The rule reads the job's identity, not the Git layout. Review 1 (Fable, 2026-11-16) showed why: a first build took the primary checkout of any linked worktree as the plant, and that broke sessions whose plant is a hand-made linked worktree (7 registered projects on this seat): their wake hook and `group start` still used the worktree. A checkout that is not the caller's own job worktree keeps today's answer, also when the environment belongs to a job of another plant.
- `spawn` from a job's own worktree builds the child's worktree in the plant's one root, `<plant parent>/.<plant>-limen-worktrees/<job>`. The child's base stays the HEAD of the spawning checkout.
- `prune` keeps its one root and its one rule. The comment that names nested roots goes with them.
- Group and workspace routes keep their own root rules.

## Out of scope

- Removal of the nested roots that exist on the seat. The coordinator does that by hand after this lands, under the same rule (no starting, running or open-group job keeps the path).
- `limen prune --retire` (F965) and `Ticket:` pointers (F966).

## Acceptance

- On a fixture plant, `jobs`, `wait`, `steer`, `stop` and `land` run from a job's own worktree (with that job's environment) resolve the plant's job.
- A session in a hand-made linked worktree that is its own plant behaves as on `main`: its spawn records the job in the worktree's `.limen`, its wake arrives, and a group started there keeps its member worktrees through `prune` in the primary checkout.
- With the environment of a job of plant A and the cwd in plant B's checkout, `ticket`, `complain`, `planning`, `spawn` and `jobs` act on plant B.
- `spawn` from that worktree records a child worktree path directly under the plant's worktree root, with the spawning checkout's HEAD as base; after the child ends, `prune` removes its worktree.
- A spawn from the plant root, a group route and a workspace route behave as before.
- `npm run check` passes in a clean worktree of the branch, with `test/` at most 3,500 lines.

## Notes

- Not in this ticket: the wake hook of a coordinator that runs as a job still watches its worktree, so such a coordinator polls job records for the finish (as today).

- Test budget: `test/` is at its cap of 3,500 lines on `main` (every file in the folder counts), so this ticket adds no net line: pay for each new test line in the same folder.
