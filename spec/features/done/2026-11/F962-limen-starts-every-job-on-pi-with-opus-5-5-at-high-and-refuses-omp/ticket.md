---
touches:
  - limen.runtime.engine
  - limen.commands
  - limen.sessions.guidance
opened: 2026-11-10
landed: 2026-11-10
---

# F962 · Limen starts every job on Pi with Opus 5.5 at high and refuses OMP

## Outcome

Adam's rule of 2026-11-10 07:08 Warsaw: "okay we need to reverse this fable 5.2 rule - opus 5.5 is now again the default one. fable 5.2 should be used only as the most powerful model, for architectural design, the most important checks and when the user explicitly asks for it". It replaces his rule of 00:25 the same day, which made Fable 5.2 the default; the part "pi instead of omp. never spawn omp" stays. Any agent that starts a job through Limen gets Pi with `pi-claude/claude-opus-5-5` at `high` when it names nothing else, and no Limen command starts an OMP process. The text that agents read names `pi-claude/claude-fable-5-2` as a supported choice for three cases only: architecture design, the most important checks or reviews, and an explicit ask from the owner.

## Scope

The first round landed on main (`e26d6fd` code, `dbf3a43` text, `f17c205` fixture) with Fable 5.2 as the fallback. This round changes the model and keeps the rest.

- **Keep as landed:** the OMP refusal on every command that takes `--engine` and on `limen continue` of an old OMP job, the fixed refusal line, the reasoning fallback `high` for a Pi job with no `--thinking`, the deleted OMP launch code, and the readers of old OMP records.
- **Code and tests (`src/`, `test/`, `bin/limen-group-fixture.mjs`).** Seam: `defaultModel` in `src/runtime/engine.ts`. The built-in fallback becomes `pi-claude/claude-opus-5-5`. The `--team` error example in `src/commands/group.ts`, the comment in `src/commands/group-rounds.ts`, the group fixture's lead command and teams, and the tests that pin the fallback (`test/s1-spawn.test.ts`) follow. `test/` holds 3,499 of its 3,500 lines; change lines in place.
- **Text that agents read (`templates/`, `templates/.history/`, `README.md`, `docs/*.md`, `docs/seat/*`).** The package route everywhere becomes `pi-claude/claude-opus-5-5` at `high`, `xhigh` only when the owner asks. State once, in `templates/agents.md` under "Engine and models", when Fable 5.2 is the choice: architecture design, the most important checks or reviews, and an explicit ask from the owner; for everything else it is not the route. `docs/setup.md` may repeat that as reference. Examples (group teams, `MODEL_FLAGS` in the seat guide, `--provider pi-claude --model …`) use Opus 5.5. After a template edit, regenerate its history line: `LIMEN_WRITE_HISTORY=1 node --test test/structure.test.ts`.

## Out of scope

- `spec/build.md`, tickets, `.pi/settings.json`, historical reports under `docs/reviews/` and `spec/`, `docs/diagrams/`.
- Seat files (`~/.pi`, `~/.agents`, `~/overment.md`) and other plants: the coordinator handles them.
- Any new model-selection mechanism: when to use Fable 5.2 is judgment in prose, not a flag, a role table or a parser.
- Pushing to origin, and GitHub Actions.

## Acceptance

- `limen spawn 'x'` with no `--engine`, `--model`, `--thinking` and no `LIMEN_*` model or engine variable records engine `pi` and model `pi-claude/claude-opus-5-5`, and the Pi command line carries that model with the bridge extension and reasoning `high` (the fake-engine test shows the argv).
- `--model pi-claude/claude-fable-5-2` and `--provider pi-claude --model claude-fable-5-2` still start a Pi job on that model.
- The OMP refusal tests pass unchanged.
- `git grep -n -i fable -- src test bin templates README.md docs/*.md docs/seat` shows Fable 5.2 only as the named choice for the three cases, or as an explicit route in a test; never as the fallback, the package route or a default example.
- `git grep -n -i -E "gpt-6" -- templates README.md docs/*.md docs/seat src bin` prints nothing.
- `npm run check` passes on the branch, and on a clean copy of main after the land.

## Notes

- Proven on this Mac on 2026-11-10 with pi 1.5.0, in `/tmp`: Limen's launch shape `--mode json --no-extensions --extension <pi-claude-bridge> --model pi-claude/claude-opus-5-5 --thinking high` answered and the stream named `pi-claude/claude-opus-5-5`; so did `--provider pi-claude --model claude-opus-5-5 --thinking high -p`. The same two shapes answered with `claude-fable-5-2` at 00:27.
- In the main checkout `npm run check` fails the structure test, because that test also walks `.limen/jobs/`, where old job folders hold copies of `.ts` files. A job worktree is a clean copy and does not have this.
- Limen is a public package. The OMP removal reaches every user once it is pushed. Adam decides the push.
- Open for Adam: the scout line on the board names Haiku 5.5 on OMP (F936). OMP is refused, so that route cannot start.
