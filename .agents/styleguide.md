# Styleguide

How code is written and organized here. It does not cover product scope or how to write for the owner.

## Shape

- Small, direct TypeScript that Node 24 and the engine run as it is. No build step.
- One file, one job. Do not add `index.ts`, `types.ts`, `utils.ts`, barrels, enums or a shared helper bag.
- Plain functions, union types and early returns. No classes and no frameworks.
- No runtime dependency.
- Mechanism in code. Judgment in `prompts/`, as prose.

## Reliable by shape

- State that must survive a restart is a file in the record of the run: `status.json`, `result.json`, `local.json`, the marker `over`. Memory holds nothing that a new session needs.
- A file that another process reads is written whole: under another name, then renamed.
- One module owns one kind of state. `status.ts` owns the phase of a run, and nothing else sets it. `record.ts` owns the names in the record folder.
- Fail at the start, not at the end. What a run needs at its last step is read when it starts.
- A pattern may read data that code wrote: a label, the origin line, the run mark of the comment that ends a run. A pattern may not read prose from a model or a person, because prose has a case that nobody tested. The one exception is an explicit command at the start of a line: `@limen` in a comment.
- An input from outside is checked against a rule, and what fails the rule goes to a visible place with its reason. Nothing is guessed: an unknown role stops the start, and a wrong rule file starts no run.
- Every watcher and timer has a stop, and the shutdown of the session calls it.
- A fact for a model is true or says that it is unknown. A failed check never reads as a pass.
- A test that fails sometimes is a finding. Find what is not reliable, in the code or in the claim of the test, and fix that.

## Prefer

- The names that the contract uses: run, role, first message, closing, handoff, record.
- Readonly inputs. Local mutation is fine; shared mutable state is not.
- Facts for the model, not gates. Code tells a model what is true and does not judge what the model wrote.
- Tests on real Git and real files. A test asserts what a reader of the record or of GitHub would see.

## No comments

The owner banned comments in code and configuration on 2026-11-20. A test fails on any comment in a script, a workflow or a hook, and configuration is plain JSON. This also bans every suppression comment, so a rule is fixed in the code and never switched off for one line.

What a comment used to say goes to a place that the checker or a test holds true:

| The comment said | Write it as |
|---|---|
| what a value is | a name: `recordDir`, `attended`, `ROLE_WHEN_NONE_IS_NAMED` |
| what the next lines do | a function with that name: `replaceWhole`, `askOnceForReady`, `deliverFromTheFirstRunOn` |
| which case this branch is | a named condition: `const detachedRunStoppedBeforeReady = ...` |
| what a number or a string means | a named constant: `RESCAN_FOR_MISSED_FILE_EVENTS_MS`, `MOST_UNCOMMITTED_FILES_LISTED` |
| what a value may be | a type: a union of the allowed words, a `readonly` field |
| how it behaves at an edge, and that it must stay so | a test whose name is the sentence: "a comment of a person that arrives while a run works starts the next run" |
| why the design is so | the commit message |
| why a lint rule exists | the list below |

A name may be long when it replaces a sentence. A name that needs a comment is the wrong name.

## Checked by `npm run check`

TypeScript in strict mode, Biome's recommended rules plus the rules that `biome.json` names, and the tests. A warning fails the check. The rules and their reasons:

- No `any`: it turns the checker off for everything that it touches. Declare the part of an outside API that the code uses, in one file that has the name of that API, as `extension/` does for the engine.
- No non-null assertion (`x!`) and no cast to silence the checker. Write a check, a narrowed type or an early return.
- Lines of 120 columns at most. Braces on every `if`, `for` and `else` body.
- Flat control flow: no `else` after `return`, because it only adds nesting, and no nested ternary, because the reader must evaluate every branch.
- Every promise is awaited, returned or given a `catch`. A promise that nobody awaits loses its error and its order. These rules are in Biome's nursery group, which can change in a minor release; the lockfile pins Biome, so recheck the group when the version moves.
- A function has at most 70 lines and a cognitive complexity of 20, so that a reader can hold it at once. Split a longer one into named steps.
- The budgets of `spec/vision.md`, in `test/structure.test.ts`.

## Proof

- A new behavior has a test that fails without it. Check that once: break the line and see the test fail.
- A test starts a program only when that program, or real Git, is what it tests, and it waits on an event, never on a fixed sleep. Each start can wait seconds on a busy Mac.
- The target for `npm run check` is 45 seconds on a quiet machine. A busy one needs longer: runs on a shared Mac took 64 to 124 seconds in December 2026, with nothing wrong. Before you blame a change, time the base commit on the same machine. A change that adds time finds the slowest test files (`node --test` prints the time of each test) and cuts program starts.

## Avoid

- A helper for a second example. A short function written twice is cheaper than a helper bag.
- A new store of state, a registry, or a parser for Markdown that a person owns.
- A rule turned off for the whole tree. An exception names its reason and only the files that it is true for.
- `try` and `catch` around a case that cannot happen.
- Code rewritten only to match a model's taste.
