![Limen](docs/limen-cover.jpg)

# Limen

**Turn a GitHub issue into a pull request on your own machines. Choose when it needs an independent review.**

I like writing code with an agent. I don't always want to stay in the conversation until the work is done. So I built Limen. I can write an issue on my laptop, let a Mac at home pick it up, and read the review on my phone.

> **Limen is my personal setup.** I didn't design it to work out of the box on other machines. I'm sharing it for inspiration. Read the code, adapt it to your workflow or borrow the pieces you find useful. I use Grok Bot to send tasks from my phone or laptop. You can give [this prompt](docs/chat.md) to your own chat or voice assistant.

[Run your first task](docs/getting-started.md) · [How I work with Limen](docs/working-with-limen.md) · [Under the hood](docs/how-it-works.md)

**[Use Limen from your usual chat →](docs/chat.md)** Give your assistant this prompt once. Ask “What needs me?”, “Draft a task for this bug” or “Send it to Limen.” The assistant can draft without GitHub access. It checks the project’s rules before dispatch.

## What runs where

I use [Home Lab](https://github.com/overment/homelab), Limen's companion project, to set up and manage my Mac workers and their tools with nix-darwin. Limen turns GitHub issues into PRs on those machines. You can also run Limen on a single Mac or Linux machine without Home Lab.

1. **Before GitHub**, I talk through what I want with Grok Bot by voice or chat and [track outcomes and priorities in Linear](docs/how-it-works.md#what-if-my-team-plans-in-linear). This step is optional: Limen reads tasks only from GitHub.
2. **On GitHub**, I write a self-contained issue describing the outcome, how to check it and what to leave alone. I add a label like `run:desk`. If two machines see it, only one can claim the issue.
3. **On that machine**, [Pi](https://pi.dev/) works in a sandbox. The builder edits files, runs checks and commits locally. The host holds the GitHub credentials, pushes the branch and opens the PR.
4. **When review is due**, a fresh session checks the exact PR commit. On a second pass it starts with the blockers and what changed. Even `review: always` allows [shortcuts](docs/reference.md#labels-and-stops). For my first task I choose [manual merge](docs/reference.md#rule-of-a-repository), add `review` and leave `fast` off.
5. **Before an automatic merge**, one worker combines ready PRs with the current default branch. Two changes can pass on their own and break the build together. To catch that, set [the same `mergeCheck` command](docs/reference.md#rule-of-a-repository) on every worker for that project. Without it, Limen verifies the Git merge but doesn't run your tests on the combined code.

My two laptops and two desktop Macs don't share a checkout. The issue, branch and PR are enough to follow the work from another device. I check open PRs and use [`limen doctor --inbox`](docs/reference.md#see-what-needs-a-decision) to find `needs-owner` questions. Reading the inbox changes nothing on GitHub. Posting a comment on a held issue can start another run.

**Save evidence before finishing.** A clean workspace can disappear as soon as the builder or reviewer publishes, before merge. That includes ignored screenshots and build output. [Run records and remaining work can expire after seven days](docs/reference.md#what-can-actually-expire).

## What does a fresh agent know?

A reviewer starts without the builder’s chat. Both get the project’s rules from the code repository at the base commit. The GitHub issue says what to change this time. A handoff can tell the reviewer what the builder tried, but the reviewer still checks the result.

Suppose a game and its renderer share research on how players notice movement. The game also has its own design notes. With [optional knowledge sources](docs/knowledge.md), the game can request both libraries and the renderer just the research. The operator approves the exact versions for each project on each machine. A run can start with one short page and search the rest when needed, without opening either source repository.

[See what reaches the first turn and what stays on demand →](docs/how-it-works.md#what-reaches-the-first-turn)

## Install and setup

> **1.0 alpha** · Already use Limen? [Check the migration notes](MIGRATION.md) **before installing or updating**. Keep version 0.1 separate. For an existing 1.0 installation, check the launcher and entry point first.

**[Start with one machine and a disposable private repository →](docs/getting-started.md)**

You'll need macOS or Linux, Node 24+, Git, GitHub CLI and Pi with a working model. Linux also needs bubblewrap. You pay your model provider directly if you use a paid model.

Only connect **private repositories where you trust everyone who can supply work**. A run label can turn someone else's issue into a task. [Keep public reports separate](docs/limitations.md#reports-and-tasks).

Your coding agent can run the commands and edit the configuration. Here's where you step in:

1. **Check the tools and install Limen.** You sign in to GitHub CLI and to your model provider in Pi. Your agent can check the tools, clone Limen and run the installer.
2. **Create and install [both GitHub Apps](docs/github-apps.md).** Open the links from `limen apps create` in your browser. Create the builder and reviewer Apps, then install both on just the private test repository.
3. **Connect the repository.** Your agent runs `limen repo add`. You review and merge the setup PR. In `~/.config/limen/config.json`, your agent sets the model and points `runsFolder` outside `$HOME`, then verifies the setup with `limen doctor --repo <repo> --engine --json`.
4. **Try one issue.** With `limen watch` running in the foreground, open a test issue and add `review`, then your run label (`run:desk` in the guide). Check the PR and its review. Stop the idle watch before enabling the optional login service below.

**[Initialize project knowledge →](docs/initialize.md)** Before the first real task, paste this prompt into a conversation with your agent in the target project. It asks what a fresh agent would get wrong in your project without knowing to look, then proposes a small change for you to review. On an existing project it also sorts the guides you already have.

[Machine configuration, field by field](docs/reference.md#configuration-of-a-machine) · [Setup steps 1–4](docs/reference.md#install-and-setup) · [Troubleshooting](docs/reference.md#troubleshooting)

<details>
<summary>Step 5 · Optional login service for macOS or Linux</summary>

**5. Start the watch at login (optional).** First verify a foreground run, wait for publication and stop the idle watch. The service starts `~/.local/bin/limen watch` and writes to `~/.local/share/limen/watch.log`.

```sh
cd ~/.local/share/limen/app
fill() {
	node -e '
const template = process.argv[1];
const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const asXml = (value) => value.replace(/[&<>]/g, (sign) => entities[sign]);
const written = template.endsWith(".plist") ? asXml : (value) => value;
const text = require("node:fs").readFileSync(template, "utf8");
process.stdout.write(text.replace(/@(HOME|PATH)@/g, (_, name) => written(process.env[name])));
' "$1"
}
```

`fill` inserts your current `$HOME` and `$PATH` and escapes XML entities for the plist. In the same shell, run only the block for your platform.

On macOS:

```sh
mkdir -p ~/Library/LaunchAgents
fill templates/service/limen.watch.plist > ~/Library/LaunchAgents/limen.watch.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/limen.watch.plist
```

On Linux:

```sh
mkdir -p ~/.config/systemd/user
fill templates/service/limen-watch.service > ~/.config/systemd/user/limen-watch.service
systemctl --user enable --now limen-watch.service
sudo loginctl enable-linger $(id -un)
```

The launcher holds the absolute Node path. If that path changes, [replace the launcher with the service stopped](MIGRATION.md#change-the-node-path). The installer never overwrites a launcher.

</details>

## Update

**Using automatic merges?** Check for Git 2.38 or newer on every worker. If you tried the preview `landing` setting, update all workers before removing it from `.github/limen.json`. [How automatic merges work](docs/reference.md#rule-of-a-repository).

[Rescue any local work you need](docs/reference.md#what-can-actually-expire) before switching versions. The first scan can expire old runs. Read [version and update limits](docs/limitations.md#versions-and-updates) before using [the updater](docs/reference.md#update). Don't update the local exercise copy. Update each machine before enabling a new repository rule that older versions can't read.

## Explore

| I want to… | Read |
| :--- | :--- |
| Tell whether a change helped | [Compare two builds](docs/working-with-limen.md#did-the-change-help) |
| Plan in Linear and deliver through GitHub | [What reaches Limen](docs/how-it-works.md#what-if-my-team-plans-in-linear) · [One outcome, two repositories](docs/working-with-limen.md#one-outcome-two-repositories) |
| Leave work running away from my laptop | [Linux VPS](docs/deployment/vps.md) · [Multiple machines](docs/deployment/fleet.md) |
| Hear from a bot when work needs me, or give each friend their own | [Wake a bot](docs/reference.md#wake-a-bot) · [Prompt for your agent](docs/wake.md) · [Add a teammate](docs/reference.md#add-a-teammate) · [Work with friends](docs/reference.md#work-with-friends) |
| Investigate in parallel or see where time went | [Local scouts](docs/reference.md#optional-local-scouts) · [Run diagnostics](docs/reference.md#see-where-the-time-of-the-runs-went) |
| Turn lessons from past runs into proposed guide changes | [Set up a maintainer](docs/reference.md#keep-the-guides-true) |
| Keep many runs from filling the disk | [Shared Git history](docs/reference.md#share-git-history-between-runs) · [What expires](docs/reference.md#what-can-actually-expire) |
| Set up a machine or troubleshoot a run | [Daily commands](docs/reference.md#daily-commands) · [Labels and stops](docs/reference.md#labels-and-stops) · [Operator reference](docs/reference.md) |
| Understand what I'm trusting | [Limitations](docs/limitations.md) · [Design principles](spec/vision.md) |

## About this project

I build Limen with my agents for my own work. The guides describe my setup. If you run it, expect to adapt it to your machines and projects. There's no hosted service or support plan.

I welcome [bug reports](CONTRIBUTING.md) and read them separately from agent tasks. I'm not accepting outside contributions or pull requests. Please [report security issues privately](SECURITY.md).
