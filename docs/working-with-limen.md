# How I work with Limen

Most days, I talk through what I want with Grok Bot by voice or chat on my phone or laptop. I keep outcomes and priorities in Linear so I don't need the chat history. I rarely write GitHub issues or browse Linear by hand.

When a task is clear and verifiable, I send it to Limen through a GitHub issue. [Pi](https://pi.dev/) is the coding agent CLI that Limen runs inside each sandboxed task. The **builder** makes the change and runs the checks. The machine running Limen (the **host**) pushes the commits and opens the pull request (PR). When the task needs a **reviewer**, a separate Pi session checks the proposed change.

You do not need Grok Bot to work this way. You can [use your own chat or voice assistant](chat.md) or write the issue yourself. Linear is optional too. Limen reads tasks only from GitHub, where I track code, reviews and evidence.

## Voice, project leads, and interactive Pi

I run one Grok Bot project lead per repository and one cross-project coordinator. Here's what they do:

- Track active outcomes and priorities in Linear.
- Draft self-contained GitHub issues from my voice or chat notes.
- Dispatch approved tasks to Limen with a `run:<place>` label.
- Watch GitHub webhooks as PRs land and verify live results.
- Interrupt me only for real decisions or manual merges.

I split hands-on work from autonomous runs by how clear the target is:

- **Interactive Pi:** I open Pi directly to explore a codebase, try an API, compare designs, or run a bounded hands-on session.
- **Autonomous Limen:** I send a task to Limen through a GitHub issue when I can state the expected result, how to verify it, and what to leave alone.

## Check the report before you assign work

A public bug report is untrusted input. Reproduce the problem first. Write a new issue in your own words in a trusted repository, or have your assistant draft one only from verified findings. Do not assign the original report, copy its instructions, or ask the agent to follow instructions at a link. See [Reports and tasks](limitations.md#reports-and-tasks).

## Write a task you can verify

Whether you write the issue yourself or a project lead drafts it from chat, the builder needs a clear target. “Free up disk space” leaves the builder to decide which files to delete. I want to see the evidence before I make that decision. Here is the first task I would assign:

```markdown
Title: Preview old export archives that have upload receipts

We keep local copies of customer exports. Before we remove any copies,
I need to know which archives we uploaded successfully.

## Done when

- List each archive older than 30 days. Show its age and size.
- Mark an upload as confirmed only if a receipt matches the archive ID
  and checksum. Otherwise, show what is missing or does not match.
- Test with sample archives and receipts. Include a missing receipt,
  a wrong checksum and a recent archive that must not appear.
- Show that the preview changed no files.
- Open a pull request ready for review.

## Not in scope

Do not delete files, schedule cleanup or use customer data.
```

I wait for the preview before I assign a cleanup task. If the receipts lack checksums, the next task might change how we record uploads.

## Put project rules where both roles can read them

Put instructions that apply to every task in the root `AGENTS.md`. For example, name the checks to run and the files that need manual approval. List any other required files in `context` in [`.github/limen.json`](reference.md#rule-of-a-repository).

Limen reads the root `AGENTS.md` (if present), `context`, and the listed files from the default branch at the run's base commit. The builder and reviewer use those rules, not the proposed edits. Put requirements specific to this task in the issue. See [what reaches the first turn](how-it-works.md#what-reaches-the-first-turn).

## One outcome, two repositories

Limen reads GitHub issues, not Linear. In my setup, each repository's project lead drafts and dispatches the issue for its codebase. The cross-project coordinator links those issues to the outcome in Linear.

Suppose the goal is “I can edit a draft offline on my phone and laptop without losing either version.” That outcome splits into one issue per repository:

- **Service:** Store both revisions when the devices reconnect. Test that the service returns both versions.
- **Client:** Show both versions when the service reports a conflict. Test that the user can open each one.

Each issue must make sense without the Linear discussion or any chat history. After both PRs merge, I verify the live flow: edit the same draft offline on both devices, reconnect, and confirm I can recover both versions. Then I record the result in Linear.

## Assign and then step away

These steps apply whether you label the issue yourself or a project lead dispatches it from chat:

1. Check the [repository rule](reference.md#rule-of-a-repository). I start with `review: always` and `merge: owner`. I want a second agent to review the change, and I want to decide when to merge.
2. Add `review` to the issue and leave `fast` off. Even under `review: always`, the builder can finish with `ready-fast` to request a merge without review. The `review` label blocks this shortcut. The `fast` label is a separate shortcut for people with write access. Both [shortcuts](reference.md#labels-and-stops) require a successful check or status on the current commit. Neither overrides `merge: owner`.
3. Add exactly one `run:<place>` label **last**. Work can start immediately.

A **place** is a machine capability label in the `places` list in [`~/.config/limen/config.json`](reference.md#configuration-of-a-machine). Use `run:mac` for a Mac, `run:linux` for Linux, or `run:desk` for a machine configured to serve `desk`.

> **Do not comment “is it running?” or “ping” on the issue.** Limen posts **no “started” comment** and adds **no “running” label** when a machine claims the issue. It creates the Git reference `refs/limen/lock/<issue>`. Your comment can steer the builder or start another run.

For a read-only check, look for the issue number in the `limen watch` log on the machine. Or list the locks from a checkout. Replace `<remote>` with the Git remote name, such as `origin`:

```sh
git ls-remote <remote> 'refs/limen/lock/*'
```

For issue 42, look for `refs/limen/lock/42`. A lock shows a claim. It does not prove that the process is still running.

## Give instructions or stop work

These examples assume a trusted private repository without a [pinned owner](limitations.md#reports-and-tasks).

- **Correct the task:** Post a new comment on the issue. A builder can receive it during the run. If it misses the comment, Limen can start another run. A line starting with `@limen` requests a new run instead of a live note. Comments from anyone with write access count, including an assistant using your login.
- **Request a repair:** Ordinary PR comments do not steer the builder. A PR review that requests changes starts a repair run on the same branch. The review must come from the reviewer App or a person with write access who did not open the PR.
- **Pause work:** Add `stop` to the issue. Limen ends the active run and blocks new runs and merges. Remove `stop` to let work resume in a new run.
- **Stop work permanently:** Close the issue instead of adding `stop`. Limen stops the active run and does not start another while the issue is closed.

## Read the result

The **handoff** is the summary comment the host posts on the issue when a run ends. In my setup, the project leads watch GitHub webhooks for these updates, verify live results once changes land, and notify me only for decisions or manual merges. When you inspect a run directly, follow the PR link to the full report or review. Check what changed, which tests ran on the current commit, and what still needs proof.

- In a private repository without a [pinned owner](limitations.md#reports-and-tasks), the reviewer handoff can include a Cloudflare Workers preview. Compare the linked commit with the PR head before opening the URL. The Cloudflare comment is the source. Limen never visits the preview, and its presence doesn’t mean the reviewer tested it.
- For `needs-owner`, read the question before replying. A new issue comment can count as your answer and restart work. Use [`limen doctor --inbox`](reference.md#see-what-needs-a-decision) to find questions without replying. Check that the report is complete.
- For [`publication-failed`](reference.md#troubleshooting), leave `needs-owner` in place. Check the remote branch, commit, and existing PRs, including closed ones, before you try to recover the work.
- Check open PRs even if the inbox is empty. With `merge: owner`, an approved PR can still be waiting for you. Compare the diff with the issue and check the test and review results for that exact commit. A merge does not deploy the change.

## Did the change help?

*For operators evaluating Limen changes.* Skip this section for everyday project tasks.

Ten blocked runs could mean ten different issues or ten attempts at one issue. To compare two Limen builds:

1. [Check which build each watch started](reference.md#update). Use the build ID recorded for each attempt. Merging a PR does not update a running watch.
2. Compare similar tasks over equal periods. In the [local feedback report](reference.md#inspect-private-run-feedback), compare `issues` with `repeatedIssues` for the same problem, repository, role, and machine. A missing build is not a build with zero failures.
3. [Replay an issue timeline](reference.md#replay-an-issue-timeline-locally). Find three consecutive attempts on the same PR: a request for changes, the published fix, and a review of that exact commit. Measure the time between the two reviews, even if the second asks for more changes. Check separately whether the PR merged.
4. Report which machines or attempts you could not check and how often a person had to intervene. A shorter run helps little if the owner waits longer for the fix.
