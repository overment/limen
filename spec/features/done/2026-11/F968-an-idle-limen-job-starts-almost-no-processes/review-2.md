PASS. Commit reviewed: c1487ebb (F968 repair 1). The finding from review 1 is fixed. On a platform where Node has no native recursive watch (Linux), a hosted supervisor opens no worktree watch. Its only remaining watch is one unref'd, non-recursive watch on the job folder, which is closed when the watch loop ends. So nothing keeps the supervisor alive after its job ends. One wrong line in `notes.md` should be fixed before landing (see below).

## The check most likely to prove it wrong
- **No worktree watch off macOS and Windows.** `src/project/git.ts:395` sets `native = darwin || win32`. Elsewhere `folders = []` (`git.ts:411`), so `fs.watch` is never called. The cached answer is read again after 60 s (`git.ts:436-437`).
- **Everything is closed at the end.** `watchHostedAgent`'s `finally` (`src/runtime/supervisor.ts:179-183`) closes the waker and calls `watch.idle.tree?.close()`. The cache opens nothing when it is created (`supervisor.ts:108`), so an error before the `try` leaves nothing open.
- **No timer is left.** The only timer is the one in `waker.wait`, and it is cleared when the wait resolves (`quiet-poll.ts:42-50`). Signal listeners do not keep Node alive.
- **Probe result.** A preload swaps every recursive `fs.watch` for Node's own Linux JS fallback (`internal/fs/recursive_watch`). The probe then drives `worktreeCache(platform)` and `jobFolderWaker` the way the supervisor does. Log: `/tmp/f968-rereview/probe.log`.
  - `linux` with close, `linux` without close, and `freebsd`: no recursive watch is opened, and the process exits by itself.
  - Control (`darwin` with the fallback and no close): still alive after 4 s, so the probe does detect a hold.
  - `darwin` with close (fallback or native): exits.
  - The waker woke on a `session-ended` write each time.
- **Not tested:** no run on a real Linux host. The probe uses Node 24.1's fallback class on macOS.

## The rest of review 1
- **Group deadline:** fixed. Each pause is capped by `until` (`supervisor.ts:205`), and `stopForGroup` returns the deadline (`supervisor.ts:240-261`). `deadline` is always a number in `GroupMember` and `GroupRun`, so a NaN pause cannot happen.
- **Kill bound:** fixed. `QUIET_MAX_MS = 9_000` (`quiet-poll.ts:5`), and the confirm pauses are 250 ms (`supervisor.ts:235`). Measured 9.23 s against the 11 s limit (`~/.overment/limen-f968-evidence/kill-repair.txt`, code 46828b49). From 46828b49 to c1487ebb only `notes.md` changes.
- **Pane relocation:** fixed. `shown.pane` is recorded and compared (`supervisor.ts:555-558`).
- **U10:** fixed. It now waits at most 5 s and closes the cache.
- **Stall timing comment:** corrected (`wrapper.ts:350-351`).
- **Linux rename-over gap:** no longer applies, because Linux has no watch.

## Acceptance (`ticket.md`, 5 items)
1. **Timers listed in `notes.md`:** met. The table is updated to 9 s and the group deadline.
2. **Idle hosted job drops at least 10 times:** met. 1.475 → 0.125 starts/s, 11.8 times, at 46828b49 (`repair-hosted.table.md`). The code is the same as c1487ebb. The detached job goes 1.000 → 0.100; repair 1 did not change the wrapper's sampling.
3. **Finish and kill timing:** met. Finish recorded in 57 ms (`finish-after.txt`); the repair does not change the finish path. Kill recorded in 9.23 s, under the 11 s limit.
4. **S2 and S3 still report stalls:** met.
   - I ran each file alone at c1487ebb: u10 2/2 and S3 6/6 pass (`/tmp/f968-rereview/u10-git-status.log`, `s3-finish-wake.log`).
   - S2 gave 5/6 for me (`s2-hosted.log`). The test "limen highlight marks what Limen writes into Herdr…" hit the 180 s timeout.
   - That hang is older than F968. The same file on the code before F968 (0f96b3aa, exported with `git archive`) hangs in the same test (`/tmp/f968-rereview/s2-base.log`). An exported copy of c1487ebb passes 6/6 (`s2-cand.log`), as does the worker's `s2-rerun.log`.
   - F968 does not touch the code that writes those labels (`hook/hosted.ts`, `hook/wake.ts`).
5. **`npm run check` passes and `test/` stays at or below 3,500 lines:** the line count is met (3,339 in `.ts` + 161 in `fake-engine.mjs` = 3,500). The full check is not proven: the worker's `check-repair.log` at c1487ebb ends with **exit 1**, because the highlight test timed out. Coordinator: run the full check, and run it again if only that test fails.

## Fix before landing (notes only)
- `notes.md:117` says that S2 and S3 "pass in `npm run check` (`check-repair.log` after repair 1)". That log shows exit 1. Change the line to name the highlight timeout and cite `s2-rerun.log`.

## Notes (no change needed)
- **Linux now takes longer to notice a clean tree.** A tree cleaned from outside while the agent sits idle is seen up to 60 s later, not about 1 s. The tree is read only after at least 60 s of idle (`supervisor.ts:486-499`), so a commit the agent makes in a turn is still read fresh. In the meantime the session stays open, which is the safe direction.
- **Open items carried forward:**
  - Tool calls less than 3 s apart delay the first stall sample. The comment now says so.
  - When Pi runs two tools in parallel, `activity` can read `wait` while the long tool still runs.
  - The coordinator's Ruby birth check runs per job every 30 s. This is outside the ticket's scope.
- **Highlight test:** the S2 highlight test hangs on main without F968 too. It deserves its own ticket.

## How I followed the task rules
I changed nothing in the worktree. I did not run the full `npm run check`, and I ran no `limen` command. I ran only the u10, S3 and S2 test files, one at a time, plus S2 on the two exported trees under `/tmp/f968-rereview/{base,cand}`. My probes and logs are in `/tmp/f968-rereview/`.

## Note check
- Verdict starts with PASS or FAIL and names c1487ebb: proven. The first line of this message ("PASS. Commit reviewed: c1487ebb").
- Must fix 1 (no ref'd watch or timer holds the supervisor where Node has no native recursive watch): proven. Evidence: `/tmp/f968-rereview/probe.log`, made with `/tmp/f968-rereview/probe.mjs` and `/tmp/f968-rereview/linux-watch.cjs`. Gap: no real Linux host.
- Review-1 notes addressed or carried forward: proven. `~/.overment/limen-f968-evidence/kill-repair.txt` and the file:line pointers above.
- Acceptance 1 (timers listed in `notes.md`): proven. `spec/features/active/F968-an-idle-limen-job-starts-almost-no-processes/notes.md`.
- Acceptance 2 (idle hosted job drops at least 10 times): proven. `~/.overment/limen-f968-evidence/repair-hosted.table.md`, `~/.overment/limen-f968-evidence/before-hosted.table.md`.
- Acceptance 3 (finish within 2 s, kill within the longest backoff + 2 s): proven. `~/.overment/limen-f968-evidence/finish-after.txt`, `~/.overment/limen-f968-evidence/kill-repair.txt`.
- Acceptance 4 (S2 and S3 still report stalls): proven. `/tmp/f968-rereview/s3-finish-wake.log`, `/tmp/f968-rereview/s2-cand.log`, `~/.overment/limen-f968-evidence/s2-rerun.log`. The highlight-test hang is older than F968: `/tmp/f968-rereview/s2-base.log`.
- Acceptance 5 (`npm run check` passes, `test/` at or below 3,500 lines): not proven. The line count is met (3,500), but the only full check at c1487ebb, `~/.overment/limen-f968-evidence/check-repair.log`, ends with exit 1 (the highlight timeout). The coordinator runs the full check.
- Easy-to-miss rule (no full `npm run check`, no change in the worktree, no writing `limen` command against a real plant): followed. `/tmp/f968-rereview/worktree-clean.log` comes from one `&&` chain that exited 0: HEAD is c1487ebb and `git status --short` is empty. I ran only single test files and probes, and no `limen` command.
