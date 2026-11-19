<p align="left">
  <a href="https://mega.dev">
    <img src="docs/assets/mega-logo-badge.svg" alt="MEGA.dev" width="220" height="60">
  </a>
</p>

# Limen

> **[Explore the full workflow → Towards Autonomous Product Development](https://mega.dev/autonomous-product-development)**
>
> This MEGA Drop explains the workflow behind Limen. It includes a live video walkthrough with Pi, Herdr, and Grok Bot. [MEGA.dev](https://mega.dev) shares practical articles, repos, and tools for work with AI.

You describe a task to an agent in Pi or Herdr.
The agent uses Limen to plan work, start workers, and request review.
Jobs run in separate Git worktrees and keep their task, branch, log, state, and session.
You review the results and approve merges.

Experimental software. Commands, prompts, and project files can change.

## Requirements

- macOS or Linux, with Node.js 24 or later and Git.
- [Pi](https://pi.dev), installed and authenticated. Limen starts jobs on Pi only. The package route is `pi-claude/claude-opus-5-5` at reasoning `high`; it needs the `pi-claude-bridge` Pi package and a Claude Code login.
- Herdr is optional for interactive job tabs.
- A Devin account is optional, for jobs that run as Devin cloud sessions (`--engine devin`).

See the [setup guide](docs/setup.md) for engine and Herdr configuration.

## Start

Install Limen once:

```bash
git clone https://github.com/overment/limen.git
cd limen
npm install
npm link
```

In your project’s Git repository, run:

```bash
cd /path/to/your-project
limen init
```

Open Pi (`pi`) in that directory, or start an agent tab in Herdr.
Before you ask for code, define these project files:

- `spec/vision.md`: what the project should do, who it serves, and its scope.
- `.agents/limen/styleguide.md`: code structure, conventions, and required checks.

You can ask the agent to help:

> Help me define the project vision and code styleguide before we start work.

`limen init` preserves existing specs. The repository must have at least one commit before a worker starts.

Planning is committed to Git by default. To keep planning private, run `limen planning private`. Planning files then stay in the canonical project root, and jobs read them through absolute paths. Limen does not copy them into worktrees. `limen planning` shows the current setting. `limen planning committed` restores the default for new jobs.

To update Limen, pull the package clone and use `/reload` in the agent session. A coordinator session that runs older code than the clone holds hears it once, in one line beside its next wake.
All projects on that computer use the same installed package.

## Work

1. Tell the agent the result you need, such as “Add email sign-in.”
2. The agent records a ticket, starts jobs, and requests review.
3. Inspect the result and approve the merge.

The specs describe the work. `spec/build.md` records its state.
A completed job does not prove that a feature is finished or that its branch is ready to merge.

Workers approve tools automatically and have the same access as your account.
A Git worktree is not a security sandbox. Read the [security notes](SECURITY.md).

## Picture

After `limen init`, ask the agent:

> Create a Picture map from the code and specs, and open it in my browser.

See the [Picture guide](docs/picture.md) for navigation and updates.

## Project reminders

A project can name rules that every job must follow. Write them in `.agents/limen/reminders.md` and commit the file:

```markdown
- Every database migration has a down step.
- The staging database resets each night.
```

Limen adds the file to the first prompt of every job, also a continued one, and asks the agent to follow each binding reminder. When the file is absent or empty, the prompt names no reminders. Limen reads the file in the project root, so an edit applies to the next job. Devin jobs run no Limen hooks and get no reminders.

From 2026-10-22 to 2026-11-19, each job also kept a task note (`note.md` in its job folder), and Limen compared the claims of the final message with the shell calls of the session. Both are removed. A job that calls `finish` ends `done` on that call, and the coordinator reads the job's last message.

## Complaint log

Each Limen agent can record what it dislikes about the system it worked in: Limen, the project, the tools, the docs, or the workflow. Limen asks each agent once. The agent decides. When it has no real complaint, it writes nothing.

- **The step.** A job gets the step in its first prompt, once per job. A coordinator gets it at the end of the run that handles the end of its last running job, once per such run. A coordinator session ends by an owner action (`/quit`, Ctrl+D, a closed pane, `/new`), and Pi gives no model turn after that action. So the end of the delegated work is the last time a coordinator acts by itself. A coordinator that starts no job gets no step.
- **The command.** `limen complain "<one plain sentence: what is bad and why>"` appends one line for each sentence to `spec/complain.md` in the plant root. A job in a worktree writes to the plant root too. A new file starts with the line `# Complaints`.
- **The line.** `- 2026-11-15 19:31 Europe/Warsaw · session <id> · #limen #<project> · <sentence>`. The time is the local time of the seat, with its zone. The session id is `PI_SESSION_ID`, which the bash tool of Pi gives to each command. The project is the name of the plant root folder, the same name that the finish webhook sends as `plant`.
- **Safe for parallel writers.** Limen never rewrites a line. One call adds all its lines in one append, so lines from two agents never mix. Two first writers make one title line.

Limen does not commit `spec/complain.md`. The owner reads it and decides what to do.

## Questions for the owner

A decision that waits on the owner goes in one list, not in an agent's last message. `limen ask "question" [--ticket FNNN]` records it: as the ticket's `needs-adam` ask, or as one line in the plant's `spec/asks.md`. `limen asks` lists every open question of every plant on the seat, oldest first, the same words once. `limen answer <id> "answer"` records the answer beside the question and sends one line to the asking coordinator when it still runs. Details: [Questions for the owner](docs/commands.md#questions-for-the-owner).

## Documentation

| Topic | Guide |
| --- | --- |
| Setup, models, skills, and project files | [Setup](docs/setup.md) |
| Jobs, reviews, continuation, and recovery | [Jobs](docs/jobs.md) |
| CLI commands and options | [Command reference](docs/commands.md) |
| Code structure, features, and journeys | [Picture](docs/picture.md) |
| Several teams on one feature | [Team groups](docs/groups.md) |
| Remote jobs and GitHub requests | [Remote seats](docs/remote.md) |
| Job and coordinator event webhooks | [Finish webhooks](docs/finish-webhooks.md) |
| Pane status and job status | [Herdr status](docs/herdr-status.md) |
| Optional Linear mirror | [Linear](templates/linear.md) |

See [Contributing](CONTRIBUTING.md) for development and checks.
