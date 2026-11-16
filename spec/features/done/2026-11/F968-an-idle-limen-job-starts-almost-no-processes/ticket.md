---
touches:
  - limen.runtime.hosted
  - limen.runtime.detached
  - limen.runtime.liveness
  - limen.sessions.wake
opened: 2026-11-16
landed: 2026-11-16
---

# F968 · An idle Limen job starts almost no processes

## Outcome

Adam, 2026-11-16 (via Johnny): "can we poll less often then?" On his Mac, macOS checks each process start: syspolicyd handles about 70 starts a second, tccd uses about 22% CPU and trustd about 15%. Most starts come from Limen job runners: with 26 running jobs, each runner starts `git status --porcelain`, `herdr agent get` or `ps` about once a second. After this change, an idle job starts processes only when something changed or a long backoff ran out. Finish detection, wakes, liveness, stall notices and pane metadata stay correct.

## Scope

- Every timer in the job runners and hooks that starts a process, with its interval, written to `notes.md` in this folder before the first change. Known seams: the hosted supervisor loop in `src/runtime/supervisor.ts` (`herdr agent get` each 1 s, `ps` each 3 s, `git status` each 1 s once the agent is idle for 60 s), the detached wrapper's stall watch in `src/runtime/wrapper.ts` (3 s), and the 500 ms sweeps in `hook/wake.ts` and `hook/steering.ts`.
- Event first: watch the job folder (and the worktree where a clean or dirty answer is needed), and wake the loop on a change. Without a change, back off, for example from 1 s to 10 s. Do not start a process when the cached answer cannot have changed.
- A finish the agent records (`session-ended`, `state`, `stop-requested`) is still seen at once. Only a crash without a record may take up to the longest backoff.

## Out of scope

- Coordinator wake routing, the shape of wake messages, and the Herdr metadata text.
- A new daemon or a seat-wide shared poller.

## Acceptance

- `notes.md` lists each process-starting timer before and after, with its interval and the reason it is safe.
- One idle hosted job and one idle detached job, measured for 120 s with a child-process counter loaded by `NODE_OPTIONS=--import`: process starts per second before and after, per command. The idle hosted job drops at least 10 times.
- A hosted job that calls `finish` is recorded done within 2 s; a killed hosted agent is recorded within the longest backoff plus 2 s.
- A stalled tool and an idle hosted stall are still reported, as the existing S2 and S3 tests show.
- `npm run check` passes, and `test/` stays at or below its 3,500-line cap.
