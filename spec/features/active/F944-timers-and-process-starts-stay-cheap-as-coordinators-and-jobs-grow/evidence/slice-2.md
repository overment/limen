# Slice 2 · the wake hook reads a job record again only after it changes

Measured 2026-11-30 on Adam's Mac with the real `hook/wake.ts`. Base: `78a52529`. Other jobs ran on the Mac at the same time (load average 4 to 7), so single numbers vary by about ±30%. Compare ranges, not single values.

## What changed

- The job line (`finishedJobs`) keeps the facts of each finished record in memory: state, group, origin tab, subscribers, and, for this coordinator's own jobs, label, finish time, branch, repo, and whether it has commits. A watch event that names the record drops its entry. An event with no file name, or a lost watcher, drops all entries. A record that is not finished is read on each pass. A branch that Git reported as landed is not asked about again.
- `.limen/jobs-index` (`src/job/record-index.ts`) saves the facts of finished records, with `sealed` (`owesNone`: no session is owed the wake) and `landed`. At session start, a record whose folder change time (ns) equals the saved one is not read, and a sealed one starts settled. Coordinators of one project share the file. A write is atomic, and a stale entry costs one read.
- The settled refresh, which catches lost watch events, re-checks at most 10 records each 500 ms tick. Up to 600 records the cycle stays 30 s. At 4,040 records it is about 3.4 minutes. Each re-check also compares the folder change time and the subscriber list.
- `commits` is checked by size. Alice's `commits` files hold 7.3 MB, and one holds 146 KB.

## Method

- Replicas, read-only copies of the small record files: `rsync -a --exclude 'session/' --exclude log --exclude '*.jsonl' --exclude result --exclude evidence <plant>/.limen/jobs <copy>/.limen/`, plus `spec/` and an empty `.agents/limen/`. Alice: 4,040 records, no job running. This plant: 509 records, 2 or 3 live jobs from other workers.
- `measure.sh HOOK REPLICA TAB 65` runs four sessions on fresh APFS clones (see its header). A fresh clone reads cold. Each session reports the `session_start` time, a 5 s start window and a 65 s idle window (two 30 s refreshes). CPU is `process.cpuUsage()` of the hook process, without child processes. A block is a gap past the period of a 5 ms ticker. `status` is the job line that the hook drew last.
- The "before" hook is `git archive 78a52529 hook src package.json`.
- Raw output: `runs-before.txt`, `runs-after.txt`.
- `blocks.py PROFILE` names the hook functions in each block of a `node --cpu-prof` profile.
- Harness floor: an empty plant measures 0.38% (before) and 0.40% (after) of a core when idle.

## Results

Alice replica, 4,040 records, tab `w1A2:tJ`:

| Session | Before: start block | After: start block | Before: idle CPU | After: idle CPU | Before: longest idle block | After: longest idle block |
|---|---|---|---|---|---|---|
| 1 cold, no index | 1,406 ms | 1,936 ms + 300 ms save | 2.18% | 0.67% | 492 ms | 11 ms |
| 2 warm, index | 814 ms | 0 ms | 2.08% | 0.87% | 194 ms | 10 ms |
| 3 warm, no index | 647 ms | 1,586 ms + 330 ms save | 2.11% | 0.58% | 202 ms | 16 ms |
| 4 cold, index | 1,461 ms | 12 ms | 3.39% | 0.74% | 390 ms | 11 ms |

`session_start` itself, which is synchronous, took 1,430 to 1,542 ms cold before. After, with an index, it takes 27 to 42 ms.

This plant's replica, 509 records, tab `wYN:t1`:

| Session | Before: start block | After: start block | Before: idle CPU | After: idle CPU |
|---|---|---|---|---|
| 1 cold, no index | 91 ms | 113 ms | 1.44% | 1.01% |
| 2 warm, index | 72 ms | 0 ms | 1.49% | 1.14% |
| 3 warm, no index | 79 ms | 71 ms | 1.46% | 1.15% |
| 4 cold, index | 87 ms | 0 ms | 1.90% | 1.38% |

The plant's idle CPU is mostly its live jobs (their pulse on each sweep), not its history.

- Job line: in every session the hook drew the same line before and after. Alice: `limen 0 · private files through the safe layer review 1 · F1056 failed … +46`.
- The first session without an index is the one-time cost. In an A/B test on one warm Alice clone (three pairs, alternating), the longest block was 637 to 691 ms before and 716 to 871 ms after. A separate one-time save of 265 to 762 ms followed, which asks all 4,040 records whether they owe a wake. Later saves ask only the records not yet sealed: 3 in Alice, 16 in this plant.
- Sealed records: Alice 4,037 of 4,040, this plant 493 of 509.

## Limits

- A change below a record's folder (`notify/`) that is made while no coordinator watches it reaches the next session through the settled refresh, up to 3.4 minutes later at 4,040 records. Examples: a delivered slot deleted by hand, or a subscription to a finished job. Before, it reached the session at the first sweep.
- The settled refresh still asks 20 records a second about their delivery once a plant holds more than 600 records: about 0.2 to 0.5 points of a core above the floor at 4,040.
- `sessionOwnsJobs` still checks every record when a fallback record is observed, at most once each 30 s. Its cold cost at 4,040 records was not measured on its own.
- Linux was not measured.
