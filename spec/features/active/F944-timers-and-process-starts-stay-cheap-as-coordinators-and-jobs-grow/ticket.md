---
touches:
  - limen.sessions.wake
  - limen.runtime.liveness
  - limen.runtime.hosted
  - limen.integrations.seat
  - limen.picture
opened: 2026-10-13
---

# F944 · Timers and process starts stay cheap as coordinators and jobs grow

## Outcome

An idle coordinator costs close to nothing, however many old job records the project holds and however many other coordinators run beside it. On 2026-10-13 seven idle coordinators on a project with 941 job records used about 1.6 cores between them, and every busy job made each of them sweep several times a second. Background loops must scale with live work, not with history or with the number of open panes. `audit.md` in this folder lists each loop with its measured or estimated cost.

## Scope

- The coordinator wake sweep: what it re-reads on each tick and on each watch event (`hook/wake.ts`).
- Per-coordinator loops that every pane repeats for the same project: wake status, Herdr metadata, group delivery.
- Process starts on a timer: Herdr calls in the hosted supervisor, the launchd sweep's coordinator check.
- The picture server's once-a-second read when no page is open.

## Out of scope

- The per-sweep Ruby owner check and the wrapper stall check: the fix that caches a job owner's start time (F943) covers them.
- Retiring or archiving old job records (`limen prune`) beyond what a slice needs to stay cheap.
- Linux-only paths, which read `/proc` and start no process.

## Acceptance

- With the 941-record copy from `audit.md` and one running job, the wake hook alone uses under 2% of a core (measured 21% before).
- Hook CPU does not grow with finished job records: 100 and 941 records measure within 1 percentage point.
- A busy detached job starts at most one sweep per second in each coordinator (measured 8 per second before).
- The launchd sweep starts no process for a coordinator record whose pid is gone.
- The wake still reaches the right coordinator once, and the fallback wake still reaches an idle owner, in the existing wake tests.

## Notes

- Repro harness: `audit.md` names the scratch scripts and the CPU measurement method. `ps` in the job shell is a shell builtin with wrong numbers; use `/bin/ps -o cputime=`.
- Decision for slice 1: a finished job that has nothing to deliver to this session can stay settled until a watch event touches it or the 30-second refresh runs. A fallback wake can then arrive up to 30 seconds later than today.
- Slice 2 (Adam 2026-11-30 13:33 Warsaw): the `finishedJobs` job-line pass (`hook/wake.ts`) stops re-reading every record every 30 s, and the session-start sweep stops reading every record each time. On 2026-11-30 a read-only replica of that pass took 37 ms at 504 records, 391 ms warm and 2,199 ms cold at 4,040 records, all synchronous on the Pi event loop (`tmp/evidence/jobs-folder-investigation-2026-11-30/scan-replica.mjs` in the plant checkout). The `audit.md` scripts live in job record `2026-10-12-audit-timers-and-process-starts-3a70dd26`, which automatic retention (F977) can remove; slice 2 copies what it needs into this folder.
- Decision for slice 2: what a finished record says is kept in memory and in `.limen/jobs-index`, and read again only after a watch event names the record or its folder's change time moves. Who subscribed and whether anyone is still owed a wake live below that folder; a change to them made while no coordinator watches reaches a new session through the settled refresh, not its first sweep. Above 600 records that refresh re-checks 20 records a second, so its cycle grows (about 3.4 minutes at 4,040) instead of its cost. Measurements: `evidence/slice-2.md`.
- Slice 2 landed on local main 2026-11-30 (`ff11010a`, closed with F977 in `20e4d96e`). On a 4,040-record replica: session-start block 0.8–1.5 s to 0–12 ms with `.limen/jobs-index`, longest idle block 194–492 ms to 10–16 ms (`evidence/slice-2.md`). Left open: the first session in a plant without the index still blocks about 1.5–1.9 s at 4,040 records; `sessionOwnsJobs` still checks every record when a fallback record is seen (at most once per 30 s); Linux not measured.
