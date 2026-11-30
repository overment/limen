---
touches:
  - limen.cabinet.git
  - limen.cabinet.records
  - limen.commands
opened: 2026-11-30
---

# F977 · Job records stay cheap: git starts fast, lists start no git per job, and old landed records retire by themselves

## Outcome

A plant with hundreds or thousands of job records stays fast, and its jobs folder stops growing without limit. On 2026-11-30 (investigation: `tmp/evidence/jobs-folder-investigation-2026-11-30/SUMMARY.md` in the plant checkout) each `git` start from Node cost about 93 ms on Adam's Mac because `PATH` is long (`/usr/bin/git`: about 11 ms); `limen jobs --all` took 51 to 52 s at 504 records and `limen prune --retire --dry-run` took 46.6 s, both because they start one `git` per record; and nothing retired records, so the plant holds 504 records (2.0 GB) and Alice 4,040 (8.5 GB). Adam approved automatic retention on 2026-11-30 13:33 Warsaw.

## Scope

- Resolve the `git` binary to an absolute path once for each process and use it for every `git` start in `src/` and `hook/` (`src/project/git.ts` `git()` is the starting seam; other files start `"git"` by name).
- `limen jobs --all` starts no `git` per record. `limen jobs <id>` may keep its live diffstat.
- Retire (`src/commands/prune.ts`) reads the branch list once (`for-each-ref`) instead of one `branchExists` per record.
- Automatic retention: a cheap, idempotent pass that retires finished, failed or stopped records older than a window, only when their branch landed or is deleted, at most once per interval, from spawn or the existing sweep, with a log line. The window is configurable; the default is 14 days.

## Out of scope

- The wake hook's finished-jobs pass: the idle coordinator cost ticket (F944) owns it.
- Test leftovers in `$TMPDIR`, closing the 17 open October groups, and any change to group-close rules.
- Retiring records in any other plant.

## Acceptance

- `git --version` started through the new path costs about the `/usr/bin/git` time on this seat, measured from Node.
- `limen jobs --all` at about 504 records finishes in under 2 s (51 s before); `limen prune --retire --dry-run` in under 3 s (46.6 s before).
- Tests prove the retire rules: a running job is kept; a member of a live open group is kept; a landed or branch-deleted ended record past the window is retired; one inside the window is kept; an unlanded one is kept; a second pass retires nothing more.
- The default window and how to change or turn off retention are in the docs and in `templates/agents.md`.
- `npm run check` passes; `test/` stays within the cap in `spec/vision.md`.

## Notes

- A retired record cannot be continued (`limen continue` reads its `session/`). That is why the rule stays conservative.
- Retire already deletes the landed branch of a retired record; the automatic pass keeps that rule.
