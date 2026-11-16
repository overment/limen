---
touches:
  - limen.commands
opened: 2026-11-16
landed: 2026-11-16
---

# F966 · A Ticket pointer is a path that limen finds in the spawning checkout or the plant

## Outcome

Adam, 2026-11-16 10:30 Warsaw, on the Alice complaints report (spec 7 of `alice/spec/features/complaints/`): "yes, make this right." `limen spawn` reads a `Ticket:` pointer as a ticket path, finds it in the checkout that spawns or in the plant, and says in one plain line what is missing. Three failures on Alice, 2026-11-16: a ticket that exists only on the coordinator's branch failed with a raw `ENOENT realpath`; a path in backticks failed with the backtick as part of the path; `Ticket: the F1556 …` made Limen look for a file named `the`.

## Scope

- Cause: `ticketPointers` (`src/project/planning.ts`) takes any word after `Ticket:` and strips only trailing punctuation. With the private planning source, `privatePlanningFile` resolves the word in the plant only and calls `realpath` with no message of its own.
- A pointer is a token that ends in `.md` after quote marks and backticks around it are removed. Any other word after `Ticket:` is prose.
- A relative pointer resolves in the spawning checkout first, then in the plant. The escape checks apply to both roots.
- A pointer that is in neither place gives one line: `Ticket: <path> is not in <spawning checkout> or <plant>; commit it on the spawning branch or land it first`. No job record exists after that error.
- Every reader of `Ticket:` (the finish webhook author, the job's feature list, the done wake, `continue`) reads the same pointer rule.

## Out of scope

- The plant rule for job worktrees (F964). Build on it: this ticket starts after F964 lands.

## Acceptance

- `ticketPointers` reads a pointer in backticks, a pointer in quote marks and two pointers in one task, and skips a prose word after `Ticket:`.
- `spawn` from a job worktree fixture resolves a ticket that exists only in that worktree.
- A missing ticket gives the plain line and leaves no job record.
- `npm run check` passes in a clean worktree of the branch, with `test/` at most 3,500 lines.

## Notes

- Test budget: `test/` is at its cap of 3,500 lines on `main` (every file in the folder counts), so this ticket adds no net line: pay for each new test line in the same folder.
