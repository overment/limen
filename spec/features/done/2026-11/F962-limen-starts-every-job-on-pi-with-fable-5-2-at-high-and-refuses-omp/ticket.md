---
touches:
  - limen.runtime.engine
  - limen.commands
  - limen.sessions.guidance
opened: 2026-11-10
landed: 2026-11-10
---

# F962 · Limen starts every job on Pi with Fable 5.2 at high and refuses OMP

## Outcome

Adam's rule of 2026-11-10 00:25 Warsaw: "our default model is now fable 5.2 ... and pi instead of omp. never spawn omp." Any agent that starts a job through Limen gets Pi with `pi-claude/claude-fable-5-2` at `high` when it names nothing else, and no Limen command starts an OMP process. The text that agents read (manual, role templates, docs) states the same rule, so no agent is told to select or install OMP, or to use Opus 5.5, GPT-6 Astra or GPT-6.1 Sol as a default. This replaces the built-in `openai-codex/gpt-6-astra:high` fallback and the `--engine omp` route.

## Scope

Two slices on disjoint files. They share only the refusal text below.

- **Slice A, code and tests (`src/`, `test/`, `hook/` only if needed).** Seam: `resolveSpawnEngine` and `defaultModel` in `src/runtime/engine.ts`.
  - Built-in model fallback: `pi-claude/claude-fable-5-2`. `LIMEN_WORKER_MODEL`, `LIMEN_REVIEWER_MODEL` and `--model` still win.
  - Built-in reasoning fallback: a Pi job with no `--thinking` runs at `high`, on `spawn` and on `continue`, unless its model string already ends in a `:level` that Pi reads. An explicit `--thinking` always wins. Devin jobs take no reasoning level and stay as they are.
  - `--engine omp`, `LIMEN_ENGINE=omp`, a `--team omp:…` route, and every command that takes `--engine` (`spawn`, `continue`, `group start`, `keeper`, `github review`, `github work`, `picture tick`, `picture watch on`) refuse before any job record, worktree or process exists. The error is one plain line: `OMP is not allowed: Limen starts jobs on Pi only. Use --engine pi, or drop --engine and unset LIMEN_ENGINE.`
  - `limen continue` of a parent job recorded with engine `omp` refuses too, like the Devin refusal beside it, and names the way forward: a new Pi job on the same branch (`limen spawn --branch <branch>`).
  - No switch, flag or environment variable turns OMP back on, also not for tests.
  - Keep the code that reads old OMP job records, transcripts and wakes (`jobProfile`, `sessionRuns`, the stream parser, wake routing). Delete an OMP launch path only when the deletion is small and safe; otherwise leave it and say so in the handoff.
  - Fix messages that recommend OMP, for example the `is not on PATH … pass --engine omp` line in `preflightEngine` and `[--engine pi|omp]` in the `src/main.ts` usage text.
  - Tests: a test that starts a job with `--engine omp` to prove something Pi jobs also do moves to Pi. A test of behaviour only an OMP launch has is deleted or becomes the refusal test. `test/` holds 3,499 of its 3,500 lines; new assertions replace old ones.
- **Slice B, text that agents read (`templates/`, `templates/.history/`, `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `docs/*.md`, `docs/seat/*`).** No `src/`, `test/` or `hook/` edit.
  - State the rule once in `templates/agents.md` under "Engine and models", and make every other place agree: new jobs run Pi; the package fallback is `pi-claude/claude-fable-5-2` at `high`; `xhigh` only when the owner asks; Limen refuses OMP with the error line above.
  - Replace Opus 5.5, GPT-6 Astra and GPT-6.1 Sol in examples (`docs/groups.md`, `docs/commands.md`, `docs/setup.md`, the group example in `templates/agents.md`) with `pi-claude/claude-fable-5-2`. A group example may keep a second model from another provider only as an example of a mixed group, never as a default.
  - Remove or rewrite every line that tells a reader to select, install or start OMP as a job engine or as a coordinator: `--engine pi|omp`, `LIMEN_ENGINE=omp`, `herdr integration install omp`, `omp $MODEL_FLAGS`, the OMP download in `docs/seat/agent-setup.md`. Where a Pi step replaces an OMP step and this repository or the installed `pi` and `herdr` cannot prove the Pi command, write the Pi step and mark it `not proven on a seat yet`; do not invent a version or a checksum.
  - Lines that describe how Limen reads old OMP records, or how a coordinator session that still runs OMP is woken, may stay when they are still true. Say in the handoff which ones stayed and why.
  - After a template edit, regenerate its history line: `LIMEN_WRITE_HISTORY=1 node --test test/structure.test.ts`.

## Out of scope

- `spec/build.md`, tickets, historical reports under `docs/reviews/` and `spec/`, and `docs/diagrams/`: the coordinator owns the board; history stays.
- `.pi/settings.json`, `~/.pi`, `~/.omp`, `~/.agents` and other plants: the coordinator handles seat files.
- Removing OMP support from the hooks that a coordinator session loads, and `limen init` stubs under `.omp/`.
- Pushing to origin, and GitHub Actions.

## Acceptance

- `limen spawn 'x'` with no `--engine`, `--model`, `--thinking` and no `LIMEN_*` model or engine variable records engine `pi` and model `pi-claude/claude-fable-5-2`, and the Pi command line carries that model with the bridge extension and reasoning `high` (a test with the fake engine shows the argv).
- `--thinking xhigh` reaches Pi as `xhigh`; `--model x:low` with no `--thinking` gets no second level.
- `limen spawn --engine omp 'x'`, `LIMEN_ENGINE=omp limen spawn 'x'` and `limen group start … --team omp:p/m:high` each exit non-zero with the error line above and leave no job directory (a test).
- `limen continue <omp parent>` exits non-zero and names `limen spawn --branch`.
- `git grep -n -w -i omp -- templates README.md SECURITY.md CONTRIBUTING.md docs/*.md docs/seat` shows no line that offers OMP as a choice; `git grep -n -i -E "opus|gpt-6" -- templates README.md docs/*.md docs/seat` shows no default or example route.
- `npm run check` passes on each branch, and on main after both land.

## Notes

- Proven on this Mac on 2026-11-10 with pi 1.5.0, in `/tmp`: `pi --provider pi-claude --model claude-fable-5-2 --thinking high -p` answered; so did Limen's own shape `--mode json --no-extensions --extension <pi-claude-bridge> --model pi-claude/claude-fable-5-2 --thinking high`, and the `pi-claude/claude-fable-5-2:high` form. Each stream named `pi-claude/claude-fable-5-2`.
- Limen is a public package. This change removes OMP for every user of the package once it is pushed. Adam decides the push.
- Open for Adam: the scout line on the board names Haiku 5.5 on OMP (F936). OMP is refused now, so that route cannot start.
