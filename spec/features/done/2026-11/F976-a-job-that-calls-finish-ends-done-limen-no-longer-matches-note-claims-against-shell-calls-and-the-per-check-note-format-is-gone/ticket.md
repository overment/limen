---
opened: 2026-11-19
landed: 2026-11-19
---

# F976 · A job that calls finish ends done: Limen no longer matches note claims against shell calls, and the per-check note format is gone

## Outcome

A job that calls `finish` ends done on that first call. Limen no longer compares the claims in a job's final message with the shell commands and files of its session, and no job is told to keep a task note in a fixed per-check format. The coordinator reads the job's last message, which the worker prompt already asks to open with what is not done, not proven, or blocked. Adam ordered this on 2026-11-19 13:51 Warsaw; it replaces the note text he approved for the task-note feature (F950).

## Scope

- Delete the matcher: `src/job/session-commands.ts`, its use in `src/job/task-note.ts`, and every path that exists only to carry its result (the "Note check" reader, wake and status text, finish receipt and webhook fields, tests, docs).
- Delete the task note: the format, the start, steer and finish texts, and the `note.md` and `note.first.md` records. Add no new per-check rule in their place.
- The first `finish` call records the handoff and ends the job. A detached run that ends without `finish` still gets one more turn, with one sentence that tells it to call `finish`.
- Project reminders (`.agents/limen/reminders.md`) still reach the first prompt of every job, unchanged. They no longer ask for a per-reminder report.
- The complaint step for a job keeps its text and moves to the first prompt, beside the project reminders.
- Keep the change mechanical and small.

## Out of scope

- The last paragraph of `templates/worker.md` ("Your last message goes whole to your coordinator..."). It stays as it is.
- The fresh reviewer job (`limen spawn --review`) and `templates/reviewer.md`.
- The ticket check at a job's end (`ticketCheckOpen`). It is the land gate shown early, not the matcher. Its lines stay the only source of "open checks".
- The complaint step of coordinators, and `limen complain`.
- Other plants.

## Acceptance

- `src/job/session-commands.ts` is gone, and `rg "Note check|note\.first|noteCheck|NOT_NAMED" src hook templates docs README.md` finds nothing.
- A test shows that one `finish` call ends a job `done` with its handoff as the result, and that a final message with the words "not proven" opens no check.
- A test shows that a detached run which ends without `finish` gets one turn that asks for `finish`, and then ends done.
- A test shows that the first prompt of a job carries the project reminders and the complaint step.
- A job whose branch changes a ticket that fails the ticket check still ends "done with open checks" with the `ticket check:` lines.
- `npm run check` passes. `test/` stays at or under 3,500 lines.

## Notes

- Evidence for the decision: `~/Downloads/limen-alice-3-months.html` (2026-11-19). In November, 954 of 1,503 Alice jobs with a note ended with open checks, and 249 of them were flagged only by the matcher.
- Hooks change (`hook/finish.ts`, `hook/communication.ts`, `hook/steering.ts`, `hook/wake.ts`). Open sessions keep the old code until they restart.
- Coordinator's choice, open to Adam's correction: the job complaint step moves to the first prompt because the first `finish` call now ends the job. A step at the start may collect fewer complaints than a step at the end.
