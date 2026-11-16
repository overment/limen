---
touches:
  - limen.cabinet.git
opened: 2026-11-16
landed: 2026-11-16
---

# F965 · limen prune --retire reads any number of branches and reports a failure

## Outcome

Adam, 2026-11-16 10:30 Warsaw, on the Alice complaints report (spec 6 of `alice/spec/features/complaints/`): "yes, make this right." `limen prune --retire` works on a plant of any size, and when its landed check fails it prints the error and exits non-zero. Today it prints `no finished jobs to retire` on Alice, where 3,316 job records (7.3 GiB) and 431 `limen/*` branches wait.

## Scope

- Cause: `unlandedBranches` (`src/project/git.ts`) reads `git log -p` for all finished branches into one JavaScript string and passes it to `git patch-id`. On Alice the text is larger than Node's string limit (`0x1fffffe8` characters), so Node throws. `retireFinishedJobs` (`src/commands/prune.ts`) catches every error and records "unknown", which reads as "nothing to retire".
- `unlandedBranches` connects `git log -p` to `git patch-id --stable` with a pipe between the two processes, so the patch text never enters Node. Node reads only the id lines. The list of walked commits comes from a second `git log` with no patch. `status` and `board` call the same function and get the same fix.
- `retireFinishedJobs` does not catch the error. `limen prune --retire` prints it and exits non-zero.
- `limen prune --retire --dry-run` ends with one summary line: how many job records it would retire, how many landed branches it would delete, and how many it would keep because a worktree still holds them. The owner asked for these counts before the first real run.

## Out of scope

- The first real retire on Alice. Adam decides after he sees the dry-run counts. No job runs `limen prune --retire` without `--dry-run` on a real plant.
- A size limit or batching of the retire itself.

## Acceptance

- A fixture where the Git read fails makes `limen prune --retire` exit non-zero and print the Git error.
- The retire result on a fixture with landed, cherry-picked and unlanded branches is the same as before the change.
- The dry run prints the summary line and removes nothing.
- `npm run check` passes in a clean worktree of the branch, with `test/` at most 3,500 lines.

## Notes

- Test budget: `test/` is at its cap of 3,500 lines on `main` (every file in the folder counts), so this ticket adds no net line: pay for each new test line in the same folder.
- The coordinator runs the dry run on the Alice plant after the review, from the reviewed code, and measures peak memory with `/usr/bin/time -l`.
