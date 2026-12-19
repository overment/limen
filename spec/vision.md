# Vision

## Principles

1. **The truth is on GitHub and in Git.** An issue is the task. A pull request is the landing. A merged pull request is the only "done". No session, pane or local file holds a fact that another machine needs.
2. **Model first.** A part exists only when a model cannot do the thing from inside its own session. Five things need a harness: to outlive a session, to notice an event while not running, to see other sessions, to review with a fresh context, and to share one machine.
3. **Judgment is prose. Mechanism is code.** Use models where understanding context, ambiguity, relevance, or the reader produces the value. Use code to supply verified facts, tools, and the narrowest boundary that prevents an unacceptable failure: permissions, identity, authorization, allowed side effects, idempotency, exact protocol fields, and verified machine state. Do not replace judgment with a brittle formatter, heuristic, or template merely because it is easy to test. A better model should produce a better result without rewriting code. Prose never grants authority or triggers unintended actions; a required machine envelope does not dictate the writing inside it.
4. **Structure before rules.** A sandbox, a token that cannot write, and a protected main branch prevent what a prompt can only ask for.
5. **The prompt is fixed.** Code builds it once for each run, and nothing changes it during the run. The first message of a run holds the whole task. A live builder run may also get a note: a new comment of a person on its issue, or a new title or body of the issue. A note is a copy of text that stays on GitHub, and the builder decides what it means.
6. **A heartbeat, and no message that can be lost.** The loop reads GitHub on each tick and decides from what it reads. The tick is the heartbeat: `limen watch` reads GitHub each 15 seconds while a tick has activity, then each 30 and each 60 seconds after ticks that have none, and it also wakes at once when the engine of a local run exits (`host/watch-wake.ts`). An input that arrives while a run works stays on GitHub. A note to a live builder run is a copy of it, so no note can lose it: an input that the run did not get starts the next run when that run ended, and so does an input that a run got before it died or was stopped.
7. **A run is short, and a machine keeps nothing that is the truth.** A dead run starts again from the issue and the branch.
8. **Reuse.** Git, `gh`, Pi and GitHub do most of the work. Limen has no runtime dependency.

## Budgets

Proposed. Only the owner changes a budget. `test/structure.test.ts` holds the code to them.

| Thing | Limit |
|---|---|
| One source file of `extension/`, `github/`, `host/`, `loop/`, `apps/`, `bin/`, `cli/` or `machine/` | 400 lines |
| The fixed prompt of a run: the text that Limen writes | 15 KB |
| The fixed prompt of a run: the text of the project, its `AGENTS.md` and the files that its rule file lists | 128 KB (set by the owner on 2026-12-05) |
| Commands | 5 |
| Roles | 2 |
