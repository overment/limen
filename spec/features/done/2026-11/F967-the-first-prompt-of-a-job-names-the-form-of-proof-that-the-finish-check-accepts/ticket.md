---
touches:
  - limen.sessions.guidance
opened: 2026-11-16
landed: 2026-11-16
---

# F967 · The first prompt of a job names the form of proof that the finish check accepts

## Outcome

Adam, 2026-11-16 10:30 Warsaw, on the Alice complaints report (spec 11 of `alice/spec/features/complaints/`): "yes, make this right." He approved one new sentence in the note text of F950. A job learns at its start which form of proof the finish check accepts, so it saves its checks in that form when it first runs them. Today the rule is only in the last prompt; one agent ran every end check a second time.

## Scope

- Add exactly this sentence to `FORMAT` in `src/job/task-note.ts`, after the paragraph that ends "The easy-to-miss rule needs its own evidence.": "At the end, proof is a file, or a command from one bash call that exited 0 and joined its commands only with &&; save each long check to a log file when you run it."
- Nothing else in the note text changes.

## Out of scope

- The finish prompt and the proof rule itself.

## Acceptance

- The first prompt of a new job and of a continued job holds the sentence once.
- The test that pins the note text holds the sentence.
- `npm run check` passes in a clean worktree of the branch, with `test/` at most 3,500 lines.

## Notes

- Test budget: `test/` is at its cap of 3,500 lines on `main` (every file in the folder counts), so this ticket adds no net line: pay for each new test line in the same folder.
