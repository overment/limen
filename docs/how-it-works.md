# How a run works

Suppose two machines both see `run:linux` on issue 42 in a [trusted private repository without an owner pin](limitations.md#reports-and-tasks). Neither has to know the other exists.

1. **Read.** Each `limen watch` polls GitHub. It checks which issues belong to a place it serves. It does not require the issue author to be the owner. The decision uses the issue, prior handoffs, lock and PR state.
2. **Claim.** Each machine can try to create `refs/limen/lock/42`. Git can accept only one creation. The winning machine renews the lease. A later change or deletion has to match the ref the machine observed. A lease can expire: a lock is a fence on publication, not proof that a process is alive or dead.
3. **Build.** The host checks out `run/42` directly, starting from the [selected base](reference.md#a-separate-development-branch) if the run branch is new. That base is normally the default branch. Pi gets project instructions from the trusted base commit, not the proposed change. The builder chooses when to commit. For `ready`, `ready-fast` and `continue`, `finish` requires a clean Git status. A dirty or unreadable checkout gets a refusal. Either role gets [one reflection](../prompts/reflection.md) on its first valid `finish`. It calls `finish` again to end the run, normally without a proposal or any more edits. The separate reminder for an unattended agent that forgets `finish` still comes at most once.
4. **Publish.** Host code, not a shell command in the sandbox, pushes commits and writes GitHub documents as the builder App. An ended run has a machine-readable mark in its issue comment. Check the branch and PR as well as the comment: publication itself can fail.
5. **Review.** When required, a separate run judges the assigned commit. Limen matches a published builder report to its attempt and identifies whether the reported commit matches the checkout. Two attempts can end on the same commit. A matching report tells the reviewer what to verify, not whether the checks passed.
6. **Land.** A repository rule sets who can merge. I start with manual merge. A new head needs new evidence. Some changes, including changes to the rules or protected project instructions, always need a person. A merge closes the linked issue; it doesn't deploy the result.

**Cleanup follows each run, not the merge.** A reviewer gets a fresh checkout, so the builder’s clean workspace may already be gone. Put evidence the reviewer needs in the handoff or an approved durable location before finishing. [What survives a run](reference.md#what-can-actually-expire) explains the separate deadline for logs and unpublished edits.

## What reaches the first turn?

For each GitHub attempt, Limen starts a fresh Pi session with one code checkout. It does not replay the last session or put every file in the prompt. The [host](../host/engine.ts) disables automatic loading of personal skills, extensions and prompt templates. It loads Limen’s extension explicitly. A project can also request [named extensions](reference.md#named-pi-extensions) that the operator has granted for that repository and role. These run with the machine account’s rights, outside the command sandbox.

| Input | What the agent gets | Where it comes from |
| --- | --- | --- |
| Run rules | How to work, report a result and stop. A builder, a reviewer and a maintainer have different jobs. | The installed [run prompt](../prompts/contract.md) and the [builder](../prompts/roles/builder.md), [reviewer](../prompts/roles/reviewer.md) or [maintainer](../prompts/roles/maintainer.md) prompt. |
| Project rules | The standard each role must follow. A proposed change cannot rewrite its own review criteria. | Root `AGENTS.md` if present, then files listed in `context` in `.github/limen.json`, all from the selected branch at the run’s base commit. |
| Current work | The issue, labels, relevant comments and owner answers. The host adds the branch, base, sandbox limits, time budget, recent outcomes and a summary of nearby work when available. | GitHub and the host’s observations. A repair can include blockers. A review names the PR commit and can include a builder handoff. |
| [Skills](reference.md#skills-of-a-run) | Names, descriptions and paths. The model reads the instructions when needed. | Explicit paths to the run's copy of Limen skills and any project skills granted for this repository and role, from the base commit. |
| Optional background | A separate message with source IDs, revisions, page counts and pages marked `always`. | [Reviewed knowledge exports](knowledge.md) requested at the base commit and independently granted to this repository on this machine. |

Limen combines the run and project rules into a **fixed prompt**. Current work arrives in the **task message**. A live builder can receive later issue edits and eligible comments as notes. They do not change the fixed prompt or the library versions. The [sandbox](../extension/sandbox.ts) restricts what tools can do regardless of what a note asks.

**On demand:** the agent inspects code and tests in its checkout. When libraries are enabled, it can list pages, search for literal text and read a page by its full name. The model sees only the approved exports, not the original notebooks. An ordinary link does not import another page. Linear discussions and personal chat history are not automatic inputs.

**Three layers.** What an agent must know, and when it arrives, decides where you write it:

| Layer | When it arrives | How it changes |
| --- | --- | --- |
| **Foundation:** what every run must know | Always, as project rules | You rewrite it in place. Code never merges that change; a person does. |
| **Situation:** what matters to this assignment | With the issue, as current work. Limen adds prerequisites, earlier outcomes and nearby work. It cannot add the product decision behind the task, so write that on the issue. | It ends with the assignment. |
| **References:** topic pages, examples and history | When the agent opens them | A builder corrects what holds now, above the dated history. The [repository rule](reference.md#rule-of-a-repository) decides who merges it. |

An agent can't look up a constraint it doesn't suspect. So each pointer in the foundation states the main fact of the page it names. When that fact changes, the pointer changes too. [Initialize project knowledge](initialize.md) sorts a new or an existing project this way.

**Which `vision.md`?** A file in the repository’s `context` list sets a standard. A library page named `vision.md` supplies background, even with `always: true`. That flag changes when the page arrives, not which rules apply.

## What if my team plans in Linear?

I use Linear in [my own workflow](working-with-limen.md), but it’s optional. Limen takes tasks from GitHub alone.

Use Linear for the result people want, why it matters and how they will recognize it. A decision might need no code. For engineering work, link one or more [trusted GitHub issues](limitations.md#reports-and-tasks) to that result. Each task must make sense without opening Linear. Split a Linear issue only when someone needs to own, prioritize or accept part of the result separately, not because another repository or agent is involved.

A person or an authorized assistant can share links and report progress. Limen does not sync the trackers or dispatch work from Linear.

If a builder needs a decision, discuss it where the team works. **Answer on the GitHub issue** when you intend to resume work. A Linear reply won't reach the builder. See [one outcome across two repositories](working-with-limen.md#one-outcome-two-repositories).

## What changes on a second pass?

A reviewer asks for a regression test. The next builder adds one. The new reviewer gets the earlier findings and, when available, the previous and current commit IDs. It checks whether the test actually covers the failure and what else the fix could break. It need not repeat unrelated investigation.

| Mode | When Limen selects it | What the reviewer does |
| --- | --- | --- |
| Initial | No usable comparison from the configured reviewer App | Examine the whole PR and related failure modes. |
| Re-review | A previous verdict provides a comparison | Verify earlier blockers, then check the changes and regression risks. |
| Convergence | The App requested changes on at least two distinct commits since its last approval | Also look for a common cause and whether the approach needs to change. |

On the first pass, the reviewer blocks proven PR defects. On later passes, unresolved blockers still count, as do new faults that harm ordinary use, data, security or required checks. The reviewer lists other proven defects under **Follow-ups** with steps to reproduce them. Missing required proof and broken project rules always block. Polish and speculation never do.

An approval survives only clean merges of the default branch that Git proves left the patch unchanged. Checks always belong to the exact head. If the builder provides evidence without changing a rejected head, the watch can still ask the owner; a new green check alone does not request another review.

## Where to look in the source

| Question | Start here |
| --- | --- |
| What can become a request? | [GitHub reader](../github/read.ts) and [triggers](../github/triggers.ts) |
| What happens next? | [Decision loop](../loop/decide.ts) and [landing](../loop/landing.ts) |
| How does Limen assemble context? | [Fixed prompt](../host/run-folder.ts), [task message](../host/first-message.ts) and [optional libraries](../extension/knowledge.ts) |
| What can a command touch? | [Sandbox](../extension/sandbox.ts) and platform limits |
| What does the model decide? | [Builder](../prompts/roles/builder.md) and [reviewer](../prompts/roles/reviewer.md) |
| What survives a fresh session? | [Handoff matching](../host/previous-handoff.ts), [task memory](../spec/task-memory.md) and [review modes](../host/review-mode.ts) |
| Who actually writes? | [Host publication](../host/act-publish.ts), [locks](../github/claim.ts) and [merge](../host/act-merge.ts) |

I keep judgment in the task and the role instructions. Git, permissions and the host enforce the boundaries that I can't reliably ask a model to enforce on itself.
