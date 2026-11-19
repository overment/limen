A job that calls `finish` now ends `done` on that call. Limen no longer compares the claims of a job's final message with the shell calls and files of its session, and no job keeps a task note (`note.md`, `note.first.md`). The coordinator reads the job's last message, which `templates/worker.md` asks to open with what is not done, not proven, or blocked. Adam ordered the removal on 2026-11-19 13:51 Warsaw; it replaces the note text he approved on 2026-10-23.

Landed on local main as `ecc814a6` and `748e119b` (fast-forward), closed in `2aaddb96`: 36 files, 243 lines added, 875 removed. `npm run check` passed on `748e119b`, 85 of 85 tests; the coordinator read the whole diff and landed with no separate review.

For the next reader:
- "Done with open checks" still exists. Its only source is the ticket check at a job's end (`src/job/open-checks.ts`).
- The first prompt of a job carries the project reminders and the complaint step (`src/job/first-prompt.ts`). The complaint step moved there from the end of the job, so jobs may log fewer complaints; this was the coordinator's choice and Adam may reverse it.
- A detached run that ends without `finish` gets one turn that asks for it. This is proven with the test engine only, not with a real Pi run.
- Hooks changed (`hook/finish.ts`, `hook/communication.ts`, `hook/steering.ts`, `hook/wake.ts`). A session that was open at the land keeps the old code until it restarts.
- `npm run check` is sensitive to load: two full runs failed on timing tests at load 20 to 28, and the third passed. The ticket check can also lose its lines under load (`tar EPIPE` in `src/commands/land.ts`); that is older than this change and is not fixed.
- Not pushed.
