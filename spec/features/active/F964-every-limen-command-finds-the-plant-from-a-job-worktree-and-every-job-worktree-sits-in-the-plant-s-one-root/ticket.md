---
touches:
  - limen.cabinet.git
  - limen.commands
opened: 2026-11-16
---

# F964 · Every limen command finds the plant from a job worktree, and every job worktree sits in the plant's one root

## Outcome

Adam, 2026-11-16 10:30 Warsaw, on the Alice complaints report (spec 5 of `alice/spec/features/complaints/`): "yes, make this right." A coordinator that runs as a job works in its own job worktree. From there `limen jobs`, `wait`, `steer`, `stop`, `land`, `diff` and `open` now find the plant's jobs, as `spawn` and `continue` already do. A job that such a coordinator spawns gets its worktree in the plant's one worktree root, so `limen prune` removes it after it ends.

## Scope

- Today Limen takes a job worktree for a plant of its own. `limenRoot(cwd)` (`src/project/git.ts`) returns `git rev-parse --show-toplevel`, and a worktree has no `.limen/jobs`, so every command but `spawn` and `continue` answers `no job matches`. Seen on Alice, 2026-11-16: `limen jobs <own id>` from a job worktree.
- `spawn` builds the worktree root from the spawner's checkout, so a child of a coordinator job lands in a nested root: `<plant parent>/.<plant>-limen-worktrees/.<coordinator worktree>-limen-worktrees/<child>`. `prune` lists one root per repository and skips dot entries, so it never visits a nested root. On Alice 46 finished worktrees in 16 nested roots stayed (about 190 GiB by `du`) until a hand cleanup on 2026-11-16.
- One rule replaces the special cases: the plant of a linked Git worktree is the primary checkout of its Git common folder. `limenRoot` returns it, so every command resolves the same plant. The root part of `inheritedPlanning` and the two special cases in `spawn` and `continue` go; the planning source and the workspace repository still come from the job record.
- `spawn` builds the worktree root from the plant: every job worktree is `<plant parent>/.<plant>-limen-worktrees/<job>`. The child's base stays the HEAD of the spawning checkout.
- `prune` keeps its one root and its one rule. The comment that names nested roots goes with them.
- Group and workspace routes keep their own root rules.

## Out of scope

- Removal of the nested roots that exist on the seat. The coordinator does that by hand after this lands, under the same rule (no starting, running or open-group job keeps the path).
- `limen prune --retire` (F965) and `Ticket:` pointers (F966).

## Acceptance

- On a fixture plant with a linked job worktree, `jobs`, `wait`, `steer`, `stop` and `land` run from the worktree resolve the plant's job.
- `spawn` from that worktree records a child worktree path directly under the plant's worktree root, with the spawning checkout's HEAD as base; after the child ends, `prune` removes its worktree.
- A spawn from the plant root, a group route and a workspace route behave as before.
- `npm run check` passes in a clean worktree of the branch, with `test/` at most 3,500 lines.

## Notes

- Test budget: `test/` is at its cap of 3,500 lines on `main` (every file in the folder counts), so this ticket adds no net line: pay for each new test line in the same folder.
