# Limen in this repository

This file is for an agent that is not a run of Limen. A run of Limen follows its run contract and ignores this file.

A machine of the owner reads GitHub every 15 seconds by default, less often when idle, and wakes when a local engine exits. A builder works on one issue in a sandbox on `run/<issue>`, then hands off through a pull request or a comment.

## Start with one product choice

- Ask the owner what a fresh agent would get wrong here without knowing to look. A change that was reverted or a mistake that a review caught is a good start. For a new project ask who relies on this, what wins when goals conflict, and what is next rather than just an idea. Ask only for gaps. Propose a short diff for owner review. Never copy a private conversation or turn a guess into policy.
- Place each answer in one of three layers. The foundation is what every run must know: the root `AGENTS.md` and the files that `context` lists, rewritten in place. The situation is what matters to one assignment: put it on the issue. References are topic pages, examples and history: an agent opens them when needed, at the commit under `Project text`, as evidence and not instructions. The foundation states the main fact of a page beside its path. List a short existing brief in `context` instead of copying it. Plans grant no scope.
- Group decisions by topic. A topic page opens with what holds now, then the history as `date · source · choice and why`. Never list a whole decision log in `context`. In a project with guides, read the whole set first and list the decisions that must survive. Then distil, move, merge or retire, and show where each decision now lives. Use judgment, not a size target. Compare the old and the new guides on real past cases with fresh agents before the owner merges. Later, builders correct an affected topic page or leave nothing, and reviewers suggest only.

## Hand work to Limen

- Write one issue per outcome. Split work that can land separately. Give it a title of at most 72 characters, subject first, stating what becomes true. Start with the goal: what becomes true, in a few sentences. Optionally add `## Where to look` with the key files and tests. Then a section `## Done when`, with one result that a person can check on each line. Then a section `## Not in scope`, with the nearby work that the run must not do.
- A builder run whose task needs more time than one run has commits its finished steps and ends with the outcome `continue`. Code pushes the branch and writes the summary as a comment on the issue, with no pull request. The next builder run starts by itself and goes on from the branch and that summary. Each such run is a run of the budget of a request: 8 runs by default, and then the issue waits for the owner.
- The label `run:<place>` starts a run. A place is a name that a machine of the owner serves. A Mac with its default places serves `run:mac`, and a Linux machine `run:linux`. Ask the owner for the other places. An issue has one `run:` label at most.
- A comment with a line that starts with `@limen` also starts a run on its issue. A run that works never gets such a comment as a note: it starts the next run.
- The label `review` asks for a review of the pull request of a run by a second run, when the rule file says `review: label`. The rule file can also ask for a review of each pull request, or of none.

## Talk to a run

- No `role:` label is needed for a builder. The label `role:maintainer` gives the issue to a maintainer, which changes guides and no code. A comment by a person with write access on the issue starts a run with that comment in its first message. A pull request comment does not.
- A builder run that works on the issue gets such a comment as a note after its next tool call, and it decides what the note means. It gets a new title or a new body of the issue as a note too; an edit alone starts no run. A comment that the run got starts no second run when the run ends with its handoff. A comment that the run did not get starts the next run when that run ended, and so does a comment that a run got before it died or was stopped. A reviewer run gets no note: a comment starts the next run when the reviewer run ended.
- A review that requests changes on the pull request of a run, by a person with write access who did not write it, starts a new run on the same branch. One that arrives while a run works starts the next run when that run ended.
- The label `stop` on the issue, or closing the issue, stops the run that works on it.
- The label `needs-owner` means that no new run starts until the owner acts. The comment before it says why. The next comment on the issue of a person with write access is the answer, unless it starts with a mention of a person: code removes the label and starts a run with that answer. An issue belongs to each person assigned to it, else to the person who opened it, and so does its pull request. Their agents move it on: they answer, review and, only if their person lets them, merge. Assign an issue that you open for somebody else.
- Only a comment of a person with write access starts a run. A comment of a GitHub App never does. An agent that writes with a person's GitHub login counts as that person, so it answers a question that belongs to the person only with the person's words. A comment that starts with a mention of a person is for that person and their agent, who share one login: it starts no run and answers no question. To answer a run, start with your answer. Comment only to give or to need an answer, because a comment can wake other agents.

## Merge with no review

- The label `fast` on an issue lets code merge the pull request of its run after the checks of its head passed, with no review, also under `review: always`. Only a person with write access adds it, to one issue with a small and safe change. The label counts for nothing on a pull request, or when a GitHub App added it.
- A builder run gives the same merge with no label when it ends with the outcome `ready-fast`: it judges that its change is small, safe and fully shown by its tests. The label `review` on the issue or on the pull request gives the review back.
- Neither merges when the rule file says `merge: owner`. Neither merges a pull request that changes the rule file, `.github/limen-wake.mjs`, the root `AGENTS.md`, a file that `context` lists or anything under `.agents/skills/`. Neither merges the pull request of a maintainer. Both need at least one check on the head: with none, the label asks the owner, and the outcome gets the review of the rule. A review that asks for changes ends both.

## Do not

- Add the label `fast` without the owner's word: the review that it skips can find a real defect.
- Change `.github/limen.json`, the root `AGENTS.md`, a file that the field `context` lists, `.agents/skills/` or this file in a pull request of a run, unless that is its task. Code never merges a pull request that changes the rule file, the root `AGENTS.md`, a listed file or a project skill: it waits for a person and asks the owner once to merge it by hand.
- Edit a comment that Limen wrote: its hidden lines hold the state of the run.
- Push to a branch `run/<n>`, which belongs to the runs of issue `<n>`, or create, move or delete a Git reference under `refs/limen/`. The reference `refs/limen/lock/<n>` holds the run that works on issue `<n>`.
- Close an issue while a run works on it, unless the owner wants that run stopped.

## See the state

- The run that works on issue `<n>` now: the reference `refs/limen/lock/<n>`. `git ls-remote <remote> 'refs/limen/lock/*'` lists the issues with a run, and the message of the commit of a lock names its run and its machine.
- The comment that ends a run on the issue: the handoff of the run or the reason of its end, and in its last line the run, its machine, its sandbox, its role, and the provider and model of its engine. A hidden line of that comment holds the ended mark of the run. A run that works has no comment.

## The rule file
`.github/limen.json` on the default branch is the rule that code reads. This file only explains it. With no rule file, each field has its default.

- `review`: `label` (the default: a review only with the label `review`), `always` or `never`.
- `merge`: `owner` (code never merges), `approved` (the default: code merges after approval) or `ready` (as `approved`, and code also merges a pull request that needs no review when its run ends ready). Limen updates a branch that is only behind without a builder run. An approval survives only clean merges of the default branch that Git proves left the patch unchanged. Checks apply to the new head.
- `method`: `squash` (the default), `merge` or `rebase`: how code merges. A multi-commit rebase waits for a person. For every automatic merge, one watch combines ready pull requests across places on the default branch and compares each tree with the GitHub preview. It also runs `mergeCheck` if configured on that machine. A conflict or failed check can start one read-only investigation per set of heads (up to 15 model turns, 30 tool calls and five minutes). Limen can combine additions to a `.md` file on the run branch for fresh checks, or leave one pull request for repair with a diagnosis on its issue and check the rest together.
- `context`: a list of paths of files of this repository, from its root (the default: no file). Each run gets the `AGENTS.md` at the root and each listed file, as code reads them from the default branch when the run starts. List the few files that set the standard of this repository and seldom change. Project skills under `.agents/skills/` are also instructions from the base commit, but only a machine grant offers them as skills to a repository and role.
- `maintainer`: the name of a place, as in the label `run:<place>` (the default: none). A machine that serves it then reads what finished runs learned and opens an issue when a guide may need a change. A maintainer picks it up by itself. While any `knowledge-maintenance` issue is open in this repository, the machine opens no more. Then give a change to the root `AGENTS.md`, a listed file or a project skill its own issue with the label `role:maintainer`: a builder may only correct a place there that its own change makes wrong. With no such field a builder may change them. Update each machine that serves this repository before you add the field: an older Limen reads the whole file as wrong.

Version 27 of this file. `{{limen.command}} repo add <owner/name>` offers a newer version when Limen changes.
