---
touches:
  - limen.integrations.herdr
opened: 2026-11-18
---

# F975 · The S2 highlight test never hangs, so a full npm run check is green under load

## Outcome

The test "limen highlight marks what Limen writes into Herdr; live panes and open tabs follow it on and off" in `test/s2-hosted.test.ts` hangs until its 180 s timeout in many full `npm run check` runs on this Mac. It hangs on code from before F968 too (the F968 re-review ran it on 0f96b3aa), so no recent change caused it. Since 2026-11-16 it has made the full check red for F968, F970, F973 and other jobs, and each coordinator must rerun the file alone before a land. After this change the test passes or fails within its own bound, and a red full check means a real fault.

## Scope

- Find what the test waits for when it hangs: a pane or tab label that never arrives, a fake-Herdr call that never answers, or a detached closer from an earlier test in the same file (the F970 repair found one such race in the flagless test).
- Fix the cause, in the test or in the code it covers. Give each wait in the test its own bound with a message that names what did not arrive.

## Out of scope

- Raising the 180 s per-test timeout.
- Other load-sensitive S2 and S3 tests, unless they share this cause.

## Acceptance

- The S2 file passes 10 runs in a row while another full `npm run check` runs at the same time.
- A wait that fails names what it waited for, and ends before 180 s.
- `npm run check` passes, and `test/` adds no net line.
