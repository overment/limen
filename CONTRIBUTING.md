# Contributing

Mechanism stays small. Judgment stays in templates.

## Before a patch

```bash
npm run check
```

That is typecheck, Biome format and lint check, and the real-Git test suite. Each test has a 30s timeout so a leaked watcher fails instead of hanging. CI runs the same command on Linux and macOS.

## What belongs in source

Runtime dependencies must stay empty, and TypeScript basenames stay unique across the tree (`test/structure.test.ts`). Do not add `index.ts`, `types.ts`, `utils.ts`, barrels, enums, or a shared helper bag.

Where code lives:

- `src/main.ts` — CLI entry; `src/commands/` — one file per verb
- `src/job/` — the job record: its model, lookup, rendering, and `record.ts`, which owns state files and finalization
- `src/runtime/` — starting and supervising an engine: launch profiles, stream parsing, the detached runner, the hosted supervisor, process containment, stall detection, reaping, recovery
- `src/project/` — the project around jobs: Git and worktrees, template inheritance, the seat registry
- `src/integrations/` — systems outside files and Git: Herdr, the GitHub doorbell, finish webhooks and their receipts
- `hook/` — only the extensions Pi loads by path (`wake`, `communication`, `steering`, `hosted`). A coordinator session that still runs OMP loads them through its `.omp/extensions/` stub; Limen starts no OMP job. Installed project stubs and job launches name these paths; do not move them

- Capability — start, wait, stop, observe — belongs in `src/`
- Operating advice belongs in `templates/`
- Behavior incidents should normally change templates, not add guards
- Project context belongs in the package communication hook: stable guidance (capability frame, shop manual, speech register, the `jg` search rule when Jevgrep is installed, vision, styleguide, board digest) rides the system prompt; a short per-turn cue recalls the capability frame and names the audience; tool results recall the rule that applies; inherit package defaults when project files are absent; bound injected text; leftover-copy drift stays an advisory

Only impossible mechanics should error. Everything else informs. Migration is the exception where safety requires a complete read-only preflight: any legacy live job, handshake, type mismatch, or old/new path conflict must fail before the first write.

## Formatter and linter

Biome formats and lints. The linter runs Biome's recommended rules plus the rules `biome.jsonc` names, each with its reason; `npm run check` passes `--error-on-warnings`, so a warning fails it too. A rule turned off names its reason and only the files it is true for. Fix a diagnostic in the code: a non-null assertion becomes a check, a narrowed type or an early return, not a cast. A `biome-ignore` comment marks a site where the code is right and the rule is wrong, with that reason. Lines are at most 120 columns and every control-flow body has braces. Every function holds cognitive complexity at most 25 and at most 70 lines, blank lines not counted; a function over a limit carries a `biome-ignore` comment with its reason. The override in `biome.jsonc` holds the files it lists to the target style (no nested ternary, cognitive complexity at most 20). After `biome lint --write --unsafe`, run `npm run typecheck`: an unsafe fix can drop a needed `?.`. Regenerate shipped template history with `LIMEN_WRITE_HISTORY=1 node --test test/structure.test.ts`. `limen init` never overwrites existing project files and refuses leftover Control paths (rename or remove them by hand). Change `templates/` and `hook/` in this package; projects inherit them unless they overlay a file.
