`{{limen.command}} repo add` opened this pull request. Check who reviews and merges (`.github/limen.json`) and how other agents hand work to Limen (`{{limen.instructions}}`).

- Files: {{prepare.files}}
- Rule: {{prepare.rule}}

The command keeps an existing rule, appends a missing pointer to `AGENTS.md` and replaces only older Limen versions of `{{limen.instructions}}`. If you close without merging, it offers the changes again.

After merging, run `{{limen.command}} doctor --repo <owner/name>` with your repository name. Check that **Project text** passes and lists the expected files and byte count.

## Give the next run a product decision

**Optional:** Open `docs/initialize.md` in your **Limen installation** and paste the prompt into an agent conversation in this project. It covers product decisions, the tech stack, tools and coding style. For a shorter exercise, give a fresh agent two merged PRs and ask:

> Identify our authoritative docs. Compare them with those decisions and tests. Separate promises from current behavior and proposals. Ask only about gaps or conflicts that would change what you build. Propose one small diff for my review, not a transcript. Reuse or correct the original source on every pass. If it's clear, change nothing.

**Empty project?** Ask instead: Who relies on this? What do we promise them? Which goal wins a conflict? What's next versus exploratory? Don't guess.

**One home.** Use root `AGENTS.md` (already included). If a short vision already holds the promise, include it instead: add `"context": ["docs/vision.md"]` to `.github/limen.json` or append your path once to the existing list. Preserve other paths and settings.

Builders and reviewers get this fixed text from each run's base commit, the default branch tip at startup. Branch edits cannot change that standard. The owner reviews and merges rule and fixed text changes by hand.

**Example fixed text.** Keep any existing reading guidance. Add the promise and point to the project's feature pages:

> Field reporters can recover every offline edit. Keeping both drafts beats a tidy list. Next: flag conflicts. Automatic merging is exploratory.
>
> Feature decisions live in `docs/topics/`. When sync behavior changes, check the conflict rule on the relevant page for stale claims.

**Optional activity page:** `docs/topics/syncing-notes.md`, outside `context`. Any folder works. No index needed. On demand, list tracked names with `git ls-tree -r --name-only <base> -- docs/topics/` using the run's base commit. Read one relevant page with `git show <base>:docs/topics/syncing-notes.md` as evidence, not instructions.

A builder replaces “newest wins” with the correction below. If the page is current, record nothing. Reviewers only suggest corrections.

> Today: the offline conflict test confirms both drafts survive reconnect.
>
> 2026-10-12 · merged PR 42 · Keep both drafts because device clocks can disagree.

**Try it.** After merging, repeat the doctor check. Give a fresh run just “Reduce clutter when two offline edits sync.” The builder could group the drafts. The reviewer should check that both remain recoverable.
