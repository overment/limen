# Optional run events

**Design only.** Offer a local observer one JSON line per confirmed fact over an optional Unix socket. Drop the fact rather than delay work. GitHub and Git remain the record. No event, acknowledgement or missing event can start, stop, retry or approve work.

## Why a separate output

Today the optional trace describes one ended attempt. `labelAndReleaseTheLock` offers it only after the leased delete succeeds, including recovery. `host/attempt-trace.ts` gives retries distinct identities. `host/langfuse.ts` limits the watch to four pending exports with five-second deadlines and cancels them at shutdown.

Reusing that transport would save a writer, but would require its receiver and share its capacity. A claim must be observable before the end. Questions and merges need not belong to any attempt. Trace error status even includes `stopped`. Reuse the identity convention and the release point, not the span, status or destination. Leave traces independent.

## What would count

Observe existing results, never a decision in `loop/`, a line of `watch.log` or human prose. These are proposed observation points. No extra Git or GitHub request.

| Kind | Evidence and occurrence time |
|---|---|
| `claimed` | In `host/act-start.ts`, `claimAndStart` has created the issue lock and `claimStillDue` has just confirmed the attempt, issue and live lease. Stamp that confirmation, before local start. Not a refused or stale claim, renewal, takeover or temporary budget lock. The engine may never start. |
| `published` | In `host/act-publish.ts`, a builder's `writeTheDocuments` returned without a problem, including the final issue comment with the ended mark. Offer only after `labelAndReleaseTheLock` succeeds, at that completion time. Retain the PR number from `documentsOf` for `ready` and `ready-fast` and the pushed `end.code.head`, not a possibly stale listed tip. This includes reuse or recovery of an existing PR. A push, PR creation, local receipt or handoff alone is insufficient. Neither ready outcome means merged. |
| `reviewed` | In `github/publication.ts`, take the successful review POST result for the review step, not the later issue comment. Require the expected reviewer identity, PR, `commit_id` equal to `local.facts.review.commit` (the checkout in `host/act-start.ts`), and state matching the verdict (`APPROVED` or `CHANGES_REQUESTED`). Use `submitted_at`. On retry the corresponding row of `readReviews` in `reviewedBy` (`host/act-publish.ts`) must also match the run origin. Its current author/run check alone is too weak. Never substitute the newest PR head. A review of A remains a fact about A even if B is now current or the final comment fails. |
| `owner.wait` | On a fresh `readIssue` (`github/read.ts`), observe `needs-owner` present together with the newest question of the configured writer (`github/answers.ts`). Stamp the observation. `askOwner` normally adds the label first. `askOnceAtTheLimit` and `labelAndReleaseTheLock` add it after the comment, including recovery. Neither half alone proves both. This covers loop questions, blocked or nothing-to-do builders and failed publications. |
| `owner.clear` | For that question, `anAnswerWaits` found an unhandled authorised answer and `ownerAnswered` in `host/act-owner.ts` successfully removed `needs-owner` via `changeLabels`. Stamp the successful return. An answer alone, passing checks or a planned start is not a clear. Capacity may still prevent a start. |
| `merged` | In `host/act-merge.ts`, stamp confirmation only if the PUT response says `merged: true`. Take the PR and exact head from the request, not the returned merge SHA. `mergePullRequest` currently returns only success or error. Alternatively use a fresh `readPullRequest` reporting `merged: true` for the matched PR, including after a lost response, a competing merge or departure from the open list (`host/pull-request-facts.ts`). Use that response's `head.sha` and `merged_at`, not a cached head or the merge commit. No inference from approval, disappearance, issue closure or branch deletion. |
| `failed` | After successful leased release in `host/end-of-a-run.ts`, use the written ended mark and its `endedAt`. `publicationFailed: true` wins even over `ready` or `died`; otherwise count only `died` (`host/act-end.ts`, including failed start, timeout or expired run). Recovery uses `endThatIsWritten` and the first trusted mark per attempt from `marksIn`. A failed publication need not mean no writes landed. |

A normal engine stop after handoff (`engineAfterItsHandoff`) leaves publication for a later tick. Neither that stop, an exit code, local cleanup, a `stopped` mark, a request for changes nor a transient merge error is a failed attempt.

**Limits of the evidence.** `runPublication` discards successful responses and `readPullRequest` omits `merged_at`. A follow-up would extract only the listed facts from existing replies. Skip oversized or malformed evidence without changing the action result. A mark alone lacks PR and head; old marks can lack a failure flag even after a failed publication. Do not reconstruct success from release of a surviving lock. A lost lease, missing number, ambiguous review or unobserved merge can leave a gap.

A wait is **one logical question**, keyed by GitHub comment ID, not one tick or one label edit. A second question gets a new ID even without an intervening run. Restoring the label for the same question is not a new question. Label and comment reads are not atomic. The pair says what the watch saw, not when the label changed or who set it. Skip ambiguous pairs. A manual removal, a new question overtaking the read or a wait entirely between reads may have no matching event. A clear acknowledges removal for the question in that tick, not that no newer question exists.

## Version 1

The [synthetic fixture](run-events.jsonl) has 15 UTF-8 JSON lines and 13 distinct facts. On issue 42 the approval of the second head repeats after restart. Count it once. On issue 63 two machines see question 9101. Question 9102 starts a separate wait.

Construct each object from these fields only:

- `v` is `1`. `repositoryId` is the consistent GitHub `databaseId` from `github/poll.ts`, not a name. `issue`, `repositoryId`, `attempt`, `pr` and `question` are positive safe integers when present. `role` is `builder`, `reviewer` or `maintainer`. Take the issue-wide attempt from the claim or matching run, not a local count. Set both role and attempt to `null` for merges and questions with no run mark. Never assign the last run by proximity.
- `machine` is the observing watch's public alias (1 to 32 ASCII letters, digits or hyphens), not necessarily the actor. `occurredAt` is UTC with millisecond precision for the fact defined above. Watch times measure confirmation, not the instant of a remote edit. Use GitHub time for reviews and read-back merges, and the mark clock for failures. Never use delivery time.
- `kind` selects the row above. `published` adds `outcome` (`ready`, `ready-fast`, `continue`, `blocked` or `nothing-to-do`). Only `ready` and `ready-fast` require `pr` and `head`. `reviewed` adds `pr`, `head` and `verdict` (`approve` or `request-changes`). `merged` adds `pr` and `head`. A head is the full nonzero 40-digit lowercase hex commit. Both owner kinds add `question`. `failed` adds `cause` (`died` or `publication-failed`). `claimed` adds nothing.
- `id` starts with `github:<repositoryId>:<issue>:`. Append `<role>:<attempt>:<kind>` for attempt events, `question:<question>:<kind>` for either owner kind or `pr:<pr>:merged` for a merge. Use canonical decimal integers. One reviewer attempt targets one PR and commit. Deduplicate by ID across restart, retry of a write and other machines. A new run gets a new attempt. Neither clocks, outcome, alias nor transport enter the key. Conflicting facts under one ID are unknown, not a last-write-wins update.

Reject unknown versions, fields, kinds, invalid values or missing required facts. No free text, model output, identities of people, repository names, paths, URLs, credentials, command or routing fields. Treat even IDs as data, never instructions.

## Bounded local delivery

- Off by default. Only the watch owner could opt in at startup with a public alias and a fixed local Unix stream socket in an owner-only directory outside run access. Do not pass settings or handles to children. No listener in Limen, network destination, new dependency or required service. With export off, do not build events or open anything.
- Invalid settings disable export only. Bound validation and encoding, catch all exporter errors and never await delivery in the tick. The tick may only offer bounded scalars to a non-throwing queue. Cap the whole watch at 16 records including the active one, 1 KiB per encoded line. Drop the newest on overflow. One asynchronous writer connects to the observer and waits for each write before taking the next. No reads or acknowledgements. Bound connect plus write to one second per record. On failure or timeout destroy the socket and discard the active record. Never retry it. Cancel timers and pending work on shutdown, discard the queue and never wait for drain.
- Count drops by fixed reason (`invalid`, `full`, `unavailable`, `timeout`, `shutdown`). Report aggregate counts at most once per tick through guarded watch diagnostics, never the payload, exception or destination. Diagnostic failure also costs only the observation. A crash or loss after a local write can be invisible.
- FIFO only within one watch, not across machines. Discard incomplete lines. No disk spool, cursor, backfill, global clock or delivery guarantee. A later normal read can repeat a fact. Deduplicate before counting; do not infer missing transitions or order by arrival. For example, a second watch can observe a wait before the first releases the lock.

## Smallest follow-up test, not run here

Use the fake GitHub and bare remote of `test/watch-crash.test.ts`. Run a ready builder twice: once with export off, once with a fake writer holding its first write. In both cases require one PR at the pushed head, one trusted ended mark, no lock and another poll. Assert zero exporter work when off. In the second case, only then fail the write. Check one fixed drop diagnostic and normal shutdown with the next write still pending. Control the deadline with a fake clock and wait for tick and writer events, not sleeps.
