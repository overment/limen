---
touches:
  - limen.commands
opened: 2026-11-17
landed: 2026-11-17
---

# F971 · A land closes only the tickets its job names, and no job runs in a folder Limen did not make

## Outcome

Adam, 2026-11-17 13:00 Warsaw, on the second Alice complaints report (`~/Downloads/alice-complaints-review.html`): "Lets implement this". A land and a ticket close do what was asked and say what they did. On Alice, 2026-11-16 and 11-17: a land closed a ticket that was not landed, `limen ticket done` left moved tickets and a rewritten board uncommitted with no word, a review job ran in its coordinator's own land worktree, and two coordinators landed one job at the same time.

## Scope

- Cause 1: `jobFeatures` (`src/job/job.ts`) falls back to the F numbers that start the branch's commit subjects when the job names no ticket; a merged branch carries other jobs' commits. `limen land` closes only tickets the job names (label, id, `Ticket:` pointer). With none named it closes nothing and prints the candidates with the `limen ticket done` line. `limen board` may keep the fallback for listing.
- Cause 2: `closeTickets` (`src/project/lanes.ts`) commits only when the planning source is `committed`. Alice's is `private`, but Git tracks its tickets, so the move stays uncommitted and nothing says so. Rule: commit by explicit paths whenever Git tracks the ticket's folder; otherwise print each path left uncommitted and why.
- Cause 3: `spawn --branch B` reuses any worktree that has B checked out (`kind: "reuse"` in `src/commands/spawn.ts`). Reuse only a worktree that a Limen job record owns; for any other say `branch B is checked out in <path>, which Limen did not make; use --review to read it detached`.
- The finish step runs the strict ticket check (`landTicketCheck`) on the tickets the job's branch adds or changes and reports a failure as an open check, so an unknown ticket field shows at the job's end, not at the land.
- `limen land` of a job that another coordinator session spawned sends that session one line (`<job> was landed by <session> onto <branch>`) through the wake route it already has.

## Out of scope

- A lock that stops two lands.
- Changing Alice's planning source.

## Acceptance

- A land of a job with no named ticket on a branch whose commits start with two F numbers closes neither and prints both.
- `ticket done` in a fixture plant with the private source and tracked tickets commits the close; with untracked tickets it prints the paths.
- `spawn --branch` on a branch checked out in a hand-made worktree refuses with the plain line; a job-owned worktree is reused as today.
- A job whose ticket has an unknown front-matter field ends with that line as an open check.

## Notes

`test/` is at 3,339 of its 3,500 lines and four jobs add tests today: this ticket adds at most 40 net lines there.
