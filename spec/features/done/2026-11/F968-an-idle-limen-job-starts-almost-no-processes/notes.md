# F968 notes

## Process-starting timers, before this change

Read at 0f96b3a, before the first code change. "Runner" names the process that runs the timer. On macOS, `processInfo` starts `/usr/bin/ruby src/runtime/proc-pidinfo.rb`; on Linux it reads `/proc` and starts nothing.

| Where (at 0f96b3a) | Timer | Starts | Interval | Runner |
|---|---|---|---|---|
| `src/runtime/supervisor.ts:164` `watchHostedAgent` → `hostedAgentStatus` (`src/integrations/herdr.ts:332`) | loop, `delay(1_000)` at :188 | `herdr agent get` | each pass, about 1 s | hosted supervisor |
| `src/runtime/supervisor.ts:173` same loop, agent missing or unclassified → `followHostedAgent` → `locateHostedAgent` (`herdr.ts:238`) | `delay(1_000)` | `herdr agent list`, `herdr pane process-info` | each pass while missing or unknown | hosted supervisor |
| `src/runtime/supervisor.ts:447` `noteHostedIdle` → `worktreeState` (`src/project/git.ts:372`) | same loop, once the agent waited 60 s (`LIMEN_HOSTED_IDLE_MS`) and its last turn had text | `git --no-optional-locks status --porcelain` | each pass, about 1 s | hosted supervisor |
| `src/runtime/supervisor.ts:498` `ringHostedStall` → `reportHostedStall` (`herdr.ts:420`) | same loop, after the stall is published | `herdr pane report-metadata`; `herdr notification show` on a ring (first, then every 15 min) | each pass, about 1 s | hosted supervisor |
| `src/runtime/supervisor.ts` `sampleToolStall` → `hostedEngineOwned` → `hostedBindingInPane` (`src/runtime/hosted-binding.ts:130`) → `hostedForegroundPid` (`herdr.ts:389`); with activity `tool`, `observeToolStall` → `processRows` (`src/runtime/stalled-tool.ts:31`) | same loop, at most every 3 s | Linux only: `herdr pane process-info`, and `ps -Ao` during a tool. macOS: none, because the binding is Linux-only (`hostedBindingSupported`) | 3 s | hosted supervisor |
| `src/runtime/wrapper.ts:344` `checkStall` → `observeStall`: `processInfo` (:284), `observeToolStall` → `ps -Ao` (`stalled-tool.ts:31`) and `processInfo` (`stalled-tool.ts:91`) | `setInterval(checkStall, 3_000)` | while activity is `tool`: `ps -Ao` once and `processInfo` twice (2 Ruby helpers on macOS) | 3 s | detached wrapper |
| `hook/hosted.ts:148` `report` | `setInterval(report, 1_000)` | `herdr pane report-metadata` only when the label changes or 60 s passed; none while an advisory stands | reads files each 1 s; starts at most 1 per 60 s | Pi of a hosted job |
| `hook/steering.ts:100` `sweep` | `setInterval(sweep, 500)` plus a folder watch | nothing (readdir and file reads) | 500 ms | Pi of every job |
| `hook/group-peer.ts:158` `sweep` | `setInterval(sweep, 1_000)` | nothing (group files) | 1 s | Pi of a group member or lead |
| `hook/communication.ts:203` | once per session | `jg --help` | once | Pi of a job or coordinator |
| `hook/wake.ts:961` `sweep` → `reapDeadJobs` → `ownerAlive` → `sameBirth` (`src/runtime/reap.ts:49`, `BIRTH_RECHECK_MS` 30 s on macOS) | `setInterval`, `SWEEP_MS` 500 ms, plus a folder watch | `processInfo` per running job, at most once per job per 30 s (Ruby on macOS) | 500 ms sweep; starts per running job per 30 s | Pi of a coordinator |
| `hook/wake.ts` `finishedNow` → `finishedJobs` → `unlandedBranches` (`git.ts:94`) | cache `CACHE_REFRESH_MS` 30 s, or a change in the running set | `git log` / `git patch-id` per repo with finished jobs | at most each 30 s | Pi of a coordinator |
| `hook/wake.ts:220` `herdrReport`, `:390` `tabLabel`, `:401` tab rename, `:434` notification | sweep | `herdr pane report-metadata` when the label changes or 60 s passed; `herdr tab get` and `tab rename` when the tab tail changes; `notification show` per finish | change-driven | Pi of a coordinator |
| `src/integrations/herdr.ts:324`, `:412`, `:516` | start, stop and tab close only | `sleep 0.2`, `herdr` calls | not periodic | spawn, supervisor, closer |
| `src/runtime/contain.ts:50`, `:154`, `:163`; `src/runtime/reap.ts:160` | stop, cleanup and reap confirm only | `ps`, `processInfo` | not periodic | wrapper, `limen` commands |

## Process-starting timers, after this change

| Where | Timer | Starts | Interval | Why it is safe |
|---|---|---|---|---|
| `src/runtime/supervisor.ts` `sampleHostedAgent` → `hostedAgentStatus` | pause from 1 s, doubled after each pass that saw no change, up to 9 s (`QUIET_MIN_MS`, `QUIET_MAX_MS` in `src/runtime/quiet-poll.ts`); a watch on the job folder ends a pause at once when `state`, `session-ended`, `stop-requested` or `activity` changes; SIGTERM ends it too; no pause runs past the group deadline of the member or its run | `herdr agent get` | 1 s to 9 s | A finish, a stop (also a group stop, which runs `limen stop` per member), a turn start, a turn end and each tool call write one of these files, so they end the pause. A group deadline writes no file, so the pause ends at the deadline. Herdr states with no file (a crash, `blocked`) wait at most 9 s. A new status, a missing or unclassified agent, or a folder that cannot be watched keeps the pause at 1 s. A missing agent is confirmed over 250 ms pauses. |
| same loop, missing or unclassified agent → `followHostedAgent` | 250 ms while missing; 1 s while unknown | `herdr agent list`, `herdr pane process-info` | unchanged in kind | Only during a loss; ends with a record. |
| `noteHostedIdle` → `HostedIdleWatch.tree` = `worktreeCache()` (`src/project/git.ts`) | one pass of the loop | macOS and Windows: `git status --porcelain` only when the worktree or its Git folder changed since the last answer (native recursive `fs.watch` on both). Elsewhere (Linux): no watch; the answer is read again after 60 s. Without both watches on macOS, also after 60 s | change-driven; 60 s on Linux | The clean or dirty answer can only change when a file in the tree or the index changes. `--no-optional-locks` keeps `git status` from writing, so it cannot wake its own watch. Linux has no native recursive watch: Node's fallback opens one ref'd watch per file, keeps the supervisor alive after its job ends (its `unref()` does nothing) and can use up `fs.inotify.max_user_watches` (review 1). A cached "dirty" that turned clean only keeps the session open up to 60 s longer; a "clean" answer closes the session at once, so it is never read stale. The supervisor closes the cache when its loop ends. |
| `ringHostedStall` → `reportHostedStall` | one pass of the loop | `herdr pane report-metadata` when the shown duration or the pane changes, on a ring, or 60 s after the last report | at most 1 per 60 s after the first minute | The label text is the duration; Herdr keeps the last report. A ring still reports at once, and a relocated pane gets the label at once. |
| `sampleToolStall` | one pass of the loop, at most every 3 s | as before (Linux only) | 3 s to 9 s | Cumulative CPU time: a stall needs equal CPU across the whole window, so sparse samples find it as well. The notice can come up to two pauses late: a CPU change seen one pause late also moves the start of the window. |
| `src/runtime/wrapper.ts` `scheduleStall` → `checkStall` | a tool is sampled 3 s after it starts; while the tool, activity and progress stay the same the pause doubles, up to a sixth of the stall window and at most 30 s (3 min window → 30 s); a new tool call starts over at 3 s | as before | 3 s to 30 s | Same CPU-time argument. The notice can come up to two pauses late (worst case on the 3 min window: window + 60 s). Tool calls less than 3 s apart postpone the first sample, so an old "observation uncertain" advisory stays until the first 3 s gap. With `toolStall` at 2 s (test S3) the pause stays 3 s. |
| `hook/hosted.ts`, `hook/steering.ts`, `hook/group-peer.ts`, `hook/communication.ts`, `hook/wake.ts` | unchanged | unchanged | unchanged | The job hooks start no process on their timers; the coordinator hook is out of this ticket's scope (see Open). |

## Measurements

Method: a preload, `~/.overment/limen-f968-evidence/count-spawns.mjs`, wraps `spawn`, `spawnSync`, `execFile`, `execFileSync`, `exec`, `execSync` and `fork` of `node:child_process` (and calls `syncBuiltinESMExports`) and appends one line per start: time, pid, parent pid, `argv[1]` of the process, a tag, the function, the command and its first argument. `~/.overment/limen-f968-evidence/rate.mjs <log> <start> 120` counts one window.

Where `NODE_OPTIONS` reaches: `limen spawn` passes its environment to the hosted supervisor and to the detached wrapper (`launchDetached` spreads `process.env`), and the detached wrapper passes it to its Pi (`childEnvironment`). The hosted Pi starts in its Herdr pane, whose shell gets only the `--env` values from `startHosted`, so `NODE_OPTIONS` does not reach it. The hosted jobs load the same counter as a Pi extension instead: `--extension ~/.overment/limen-f968-evidence/count-spawns-extension.ts`, tagged `pi`.

Scratch plant `~/.overment/limen-f968-plant` (`git init`, `limen init` with this worktree's `bin/` first on PATH). Commands, from the plant:

```sh
E=~/.overment/limen-f968-evidence
# (a) idle hosted job: one bash call that leaves an untracked file, then the turn ends; the stall is published 60 s later
COUNT_SPAWNS_LOG=$E/<before|after>-hosted.log NODE_OPTIONS="--import=$E/count-spawns.mjs" \
  limen spawn --engine pi --provider pi-claude --model claude-opus-5-5 --thinking high --tab "f968-hosted-<before|after>" \
  --extension $E/count-spawns-extension.ts --task-file $E/task-hosted.md
# (b) detached job in one long tool call (`sleep 200`)
COUNT_SPAWNS_LOG=$E/<before|after>-detached.log NODE_OPTIONS="--import=$E/count-spawns.mjs" \
  limen spawn --engine pi --provider pi-claude --model claude-opus-5-5 --thinking high --detached "f968-detached-<before|after>" \
  --task-file $E/task-detached.md
node $E/rate.mjs $E/<log> <window start> 120
```

The two job Pi processes started nothing in any window; the tables list every start in the window.

### (a) Idle hosted job, 120 s, from 5 s after the stall was published

Before (window 2026-11-16T17:14:45Z, job `2026-11-16-f968-hosted-before2-719fcb32`):

| runner | command | starts | per second |
|---|---|---|---|
| hosted supervisor | `herdr agent get` | 59 | 0.492 |
| hosted supervisor | `git --no-optional-locks status --porcelain` | 59 | 0.492 |
| hosted supervisor | `herdr pane report-metadata` | 59 | 0.492 |
| all | | 177 | 1.475 |

After (window 2026-11-16T17:23:25Z, job `2026-11-16-f968-hosted-after-46d83c44`):

| runner | command | starts | per second |
|---|---|---|---|
| hosted supervisor | `herdr agent get` | 10 | 0.083 |
| hosted supervisor | `herdr pane report-metadata` | 2 | 0.017 |
| all | | 12 | 0.100 |

The idle hosted job drops 14.8 times (1.475 → 0.100 starts per second). A pass took about 2 s before, not 1 s, because each pass waited for three process starts on a loaded Mac.

After repair 1, longest pause 9 s (window 2026-11-16T17:55:56Z, job `2026-11-16-f968-hosted-repair3-813da925`, code 46828b49; log `repair-hosted.log`):

| runner | command | starts | per second |
|---|---|---|---|
| hosted supervisor | `herdr agent get` | 13 | 0.108 |
| hosted supervisor | `herdr pane report-metadata` | 2 | 0.017 |
| all | | 15 | 0.125 |

The idle hosted job drops 11.8 times (1.475 → 0.125). With an 8 s longest pause it measured 0.142, only 10.4 times (`repair-hosted-8s.table.md`, code 38267b18), so the longest pause is 9 s.

### (b) Detached job in one long tool call, 120 s, from 11 s after the first stall sample

Before (window 2026-11-16T17:16:35Z, job `2026-11-16-f968-detached-before2-3f1789ed`):

| runner | command | starts | per second |
|---|---|---|---|
| detached wrapper | `ruby proc-pidinfo.rb` | 80 | 0.667 |
| detached wrapper | `ps -Ao` | 40 | 0.333 |
| all | | 120 | 1.000 |

After (window 2026-11-16T17:29:33Z, job `2026-11-16-f968-detached-after2-5b3f436e`, task `task-detached2.md`, which sets the bash timeout to 300 s; in the first after run the agent set 120 s and the tool ended inside the window):

| runner | command | starts | per second |
|---|---|---|---|
| detached wrapper | `ruby proc-pidinfo.rb` | 8 | 0.067 |
| detached wrapper | `ps -Ao` | 4 | 0.033 |
| all | | 12 | 0.100 |

The detached job drops 10 times (1.000 → 0.100). Sample times after the tool started: +3, +6, +12, +24, +48, then every 30 s.

### Finish, crash and stall

- Finish: hosted job `2026-11-16-f968-hosted-finish-6c460cef`, idle with its pause at 10 s (code 034da7c), then steered to call `finish`. `session-ended` 17:28:38.772Z, `finished-at` 17:28:38.829Z: recorded 57 ms later. Evidence: `~/.overment/limen-f968-evidence/finish-after.txt`.
- Crash, worst case after repair 1: hosted job `2026-11-16-f968-hosted-repair3-813da925`, pause at 9 s, 250 ms confirm pauses (code 46828b49). Its Pi got SIGKILL 481 ms after a `herdr agent get` (17:58:16.269Z). `finished-at` 17:58:25.498Z, "done: hosted agent ended": 9.23 s after the kill, 9.71 s after the sample, inside 9 s + 2 s. The supervisor process was gone 2 s later. Evidence: `kill-repair.txt`.
- Crash, before repair 1: 10.96 s with a 10 s pause and 500 ms confirm pauses (`kill-worst.txt`, job `2026-11-16-f968-hosted-kill-421cba32`), too close to 10 s + 2 s on a loaded Mac (review 1). An earlier kill at a random moment (`kill-after.txt`, 1 s confirm pauses) took 3.9 s.
- Idle stall: the after hosted job published "idle 1m after 3 tool calls, session still open" 60 s after its turn ended, as before.
- S2 (hosted) and S3 (finish, wake and stalled tool) pass: the coordinator's `npm run check` at c1487eb passed 85 of 85. The worker's `check-repair.log` ended with exit 1, because the S2 test "limen highlight marks what Limen writes into Herdr" timed out at 180 s; that file passed 6 of 6 alone (`s2-rerun.log`), and the same test hangs on the code before F968 (re-review 2). U10 also asserts that the cached clean or dirty answer follows a change in the tree, within its own 5 s limit (a 1 s recheck where Node has no native recursive watch), and closes the cache; `test/` holds 3,500 lines.
- Code measured: the first after rows for (a) and the finish run used 034da7c; (b) used 034da7c too. Repair 1 does not change the detached wrapper's sampling or the finish path.

### Repair 1: no recursive worktree watch without a native one

- Probe: `~/.overment/limen-f968-evidence/linux-cache-probe.mjs` counts `fs.watch` calls by `worktreeCache(platform)` and lets the process end without `process.exit`. Log: `linux-cache-probe.log`. With `platform` "linux" (with and without `close()`): 0 watches, and the process exits by itself in about 200 ms. With "darwin": 2 native recursive watches (the tree and its Git folder), then `close()`, and the process exits.
- A failed watch cannot leave inner watches open, because only native recursive watches open, and a native watch fails as a whole.
- The group deadline caps each pause (`until` in `sampleHostedAgent`); `stopForGroup` returns the member's or run's deadline. A group stop runs `limen stop` per member, which writes `stop-requested` and wakes the loop.

## Found on the way, not changed

- Detached `activity` follows the last tool event. When Pi runs two tools in parallel (for example a `write` and a `bash sleep 200` in one message), the first `tool_execution_end` writes `wait` while the second tool still runs, so `checkStall` skips the long tool (`src/runtime/wrapper.ts` `recordEvents`). Seen in job `2026-11-16-f968-detached-before-a35679fb`.
- On macOS the detached stall watch did not fire for a CPU-idle `sleep 200` past the 3 min window, before or after this change: the Pi engine's own CPU time is part of the sum and keeps changing (known from earlier work on the stall watch).

## Open

- The coordinator's wake hook starts one `processInfo` (a Ruby helper on macOS) per running job per 30 s (`BIRTH_RECHECK_MS`), in every coordinator Pi. With 26 running jobs that is about 0.9 starts per second per coordinator. Out of this ticket's scope (coordinator side); a longer recheck or a cheaper birth check would cut it.
