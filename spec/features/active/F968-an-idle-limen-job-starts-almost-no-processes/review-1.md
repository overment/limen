FAIL. Commit reviewed: 034da7cc (F968). On macOS the change works and every Acceptance item holds. On Linux the new worktree watch makes each hosted supervisor that reaches the idle tree check run forever, and it adds an inotify watch for each file in the worktree.

## Must fix

1. **On Linux the supervisor process never exits after the worktree watch opens** (`src/project/git.ts:405-408`, used at `src/runtime/supervisor.ts:108`).
   - Node 24 sends `fs.watch(dir, {recursive: true})` on Linux to its JS fallback (`internal/fs/recursive_watch`). I confirmed the routing in Node's own `fs.watch` source: `if (options.recursive && !isMacOS && !isWindows)`.
   - The fallback reads the whole tree synchronously and starts one inner `fs.watch` per file and per folder. These inner watches are persistent (ref'd).
   - The fallback's `unref()` only unrefs `StatWatcher` entries, and it has none. So `watcher.unref()` does nothing.
   - `worktreeCache` returns no close function, and the supervisor ends by a natural exit (`main.ts` has no `process.exit`). So every hosted job that reached the idle tree check leaves its supervisor alive after it ends. Reaching the check needs idle ≥60 s, final text, no error, not blocked, and a tree.
   - Cost: 1,418 inner watches for this repo without `node_modules`. A Rust or Node worktree can need tens of thousands, which can use up `fs.inotify.max_user_watches`. Then other watchers fail too, including the job-folder waker, which would drop back to 1 s polling.
   - If the fallback fails part way (ENOSPC or EACCES), it emits `error` inside the constructor before a listener exists. That throw reaches the `catch` in `open`, but the inner watches it already started stay open.
   - Proof: `/tmp/f968-review/fallback-unref.log` runs the same fallback class on this Mac with `--expose-internals`: after `unref()` the process is STILL ALIVE after 4 s. The control `native-unref.log` (native macOS recursive watch with `unref`) exits at once. Counts are in `fallback-count.log`.
   - I did not run a real Linux supervisor; Docker is not running. The Linux lane of CI would not show this, because S2 waits on job states, not on process exit.
   - Fix direction:
     - Give the cache a `close()`, and call it in the `finally` of `watchHostedAgent`.
     - Do not use a recursive watch where Node has no native one (Linux). Watch only the Git folder there (`index`, `logs/HEAD`) without recursion, or use the 60 s recheck only.

## Notes

- **Point 1 (no missed end) holds on macOS.** `waker-probe.log`: an `atomicWrite` rename into place gives `rename:state`. A `writeFileSync` of `session-ended`, `stop-requested` or `activity` wakes the waker in ≤12 ms. A `log` write does not wake it.
  - On Linux, inotify `IN_MOVED_TO` carries the target name. That is by reasoning only, not tested.
  - `filename === null` wakes the loop. A watch error sets `watching()` to false, which keeps the pause at 1 s (`quiet-poll.ts:28-36`, `supervisor.ts:223-224`).
  - A Pi exit writes `activity` in `session_shutdown` (`hook/hosted.ts:185`). `finish` writes `session-ended` before shutdown (measured: done in 57 ms).
  - `limen stop` and group stop write `stop-requested`. SIGTERM wakes the loop (`supervisor.ts:176`).
- **Group deadline can be seen up to 10 s late, before 1 s** (`supervisor.ts:196`, `stopForGroup` compares with `Date.now()`). Fix: limit the pause to the time left before the deadline.
- **A stopped or exiting agent that lives on for more than 1 s after its `activity` write takes longer to record.** After the wake, the pause doubles again (1, 2, 4 … s), so the end is recorded up to about 10 s plus 1.5 s later. `limen stop` waits 15 s (`stop.ts:79`), so the margin is smaller.
- **Kill bound is close to its limit.** Measured 10.96 s against the limit of 12 s (`kill-worst.txt`). Three `herdr` calls at 500 ms pauses take the rest; on a loaded Mac this can go over 12 s. A 9 s maximum pause would give room.
- **Tool stall notices can come up to two pauses late, not one.** The comment at `wrapper.ts:350` and `notes.md` say one pause. A CPU change seen one pause late moves `started` later. Worst case is window + 2×30 s on the 3 min window. The stall is still found, which S3 shows.
- **Fast tool calls can keep the wrapper from sampling.** Tool calls less than 3 s apart keep resetting the timer (`wrapper.ts:228`), so `checkStall` never runs, and an old "observation uncertain" advisory stays until the first 3 s gap.
- **After a relocation the new pane can miss the stall label for up to 60 s.** `watch.shown` (`supervisor.ts:543`) does not record the pane.
- **U10 (`test/u10-git-status.test.ts`) waits with no own limit.** Its `while (cached(root) !== "dirty")` loop has no bound; only the 180 s test timeout ends it. It also never closes the cache watchers.
- **Linux rename-over gap (reasoning only).** In the fallback, a file replaced by rename (`.git/index`) keeps a watch on the dead inode, so the second rewrite is not seen. `logs/HEAD` appends still mark the cache stale. A stale "dirty" only keeps a session open.
- **The cache can never return a stale "clean".** A "clean" answer closes the session at once (`supervisor.ts:488`), so it is never read again.
- **No out-of-scope edits.** The commit touches only the listed seams and `notes.md`.

## Acceptance

1. **Timers listed before and after in `notes.md`, with intervals and reasons:** met.
2. **Idle hosted job drops ≥10×:** met. Hosted 1.475 → 0.100 starts/s (14.8×); detached 1.000 → 0.100. I reran `rate.mjs` on the 4 logs and the numbers match the tables.
   - The hosted Pi loaded the counter as a Pi extension, not through `NODE_OPTIONS`. This is written down, and that Pi started no processes.
   - The hosted "after" run is from before two later edits that do not change an idle pass.
3. **Finish within 2 s and kill within the longest backoff + 2 s:** met. Finish in 57 ms (`finish-after.txt`); kill in 10.96 s ≤ 12 s (`kill-worst.txt`).
4. **Stalled tool and idle hosted stall still reported:** met. I ran each file alone: `s2-hosted` 6/6 and `s3-finish-wake` 6/6 pass (`/tmp/f968-review/s2-hosted.log`, `s3-finish-wake.log`). `u10` 2/2 also passes.
5. **`npm run check` passes and `test/` stays ≤3,500 lines:** met on macOS. `check-final.log` shows 85/85 pass, exit 0, written after the commit; `test/` is at 3,500 lines (`test-lines.log`). The Linux lane of CI was not run.

The worktree is unchanged (`git status --short` is empty at 034da7cc). I did not run the full `npm run check`. My probes and logs are in `/tmp/f968-review/`.

## Note check

- Verdict names 034da7cc and starts with PASS or FAIL: proven. This message opens with "FAIL. Commit reviewed: 034da7cc".
- Each of the 6 check points has a finding or a "holds" line with file:line: proven. The Must fix and Notes sections above; probes in `/tmp/f968-review/fallback-unref.log`, `/tmp/f968-review/native-unref.log`, `/tmp/f968-review/fallback-count.log`, `/tmp/f968-review/waker-probe.log`. Gap: the Linux behavior is shown with the same Node fallback class run on macOS, not on a real Linux host.
- Acceptance 1 (timers listed in `notes.md`): proven. `spec/features/active/F968-an-idle-limen-job-starts-almost-no-processes/notes.md`.
- Acceptance 2 (hosted drop ≥10×, 120 s counts): proven. `~/.overment/limen-f968-evidence/after-hosted.table.md` and `~/.overment/limen-f968-evidence/before-hosted.table.md`; my `rate.mjs` rerun gave the same numbers.
- Acceptance 3 (finish ≤2 s, kill ≤ backoff + 2 s): proven. `~/.overment/limen-f968-evidence/finish-after.txt`, `~/.overment/limen-f968-evidence/kill-worst.txt`.
- Acceptance 4 (S2 and S3 still report stalls): proven. `/tmp/f968-review/s2-hosted.log`, `/tmp/f968-review/s3-finish-wake.log`.
- Acceptance 5 (`npm run check` passes, `test/` ≤3,500): proven for macOS. `~/.overment/limen-f968-evidence/check-final.log`, `~/.overment/limen-f968-evidence/test-lines.log`. Gap: the Linux lane of CI was not run.
- Easy-to-miss rule (change nothing in the worktree, no writing `limen` against a real plant, no full `npm run check`): followed. `/tmp/f968-review/worktree-clean.log` (from a single `&&` chain: `git status --short` empty at 034da7cc). I ran only the u10, s3 and s2 test files, one at a time, and no `limen` command.
