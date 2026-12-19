# One machine, one small change

I like to make the first run almost boring. The interesting part is seeing which identity wrote what, where the agent worked, and whether the change waits for you.

Use a new local user or a spare machine and an initialized **private** GitHub repository you own. A README and one commit on `main` are enough. Keep credentials, deployment workflows and production data out of the project. Enable Issues. Don't use an existing Limen installation for this exercise.

## 1. Check the tools

Install Git, [GitHub CLI](https://cli.github.com/), Node 24 or newer and [Pi](https://pi.dev/). Sign in to GitHub CLI as the person who will open the setup PR. Set up a provider and model in Pi under the same OS user who will run the watch. Model calls may cost money.

```sh
node --version
git --version
gh auth status
pi --version
```

On macOS check that `sandbox-exec` is available. On Linux install bubblewrap and verify that the user can create a sandbox. Don't use `sandbox: none` to make a failing check go away. See [Linux hosts](deployment/vps.md) and [what's been tested on each platform](setup/platforms.md).

## 2. Install this version

Choose **one** source below. Use a fresh account with the default paths, no XDG or Limen overrides and no existing `~/.local/share/limen` or `~/.local/bin/limen`. Stop on any failure. [Keep earlier versions separate](../MIGRATION.md). Check `type -a limen` first. If it finds a command, identify it before you proceed. Do not run or replace an unknown program.

**Public release.** Clone `main` from the public repository.

```sh
copy="$HOME/.local/share/limen/app"
test ! -e "$copy" && test ! -L "$copy" &&
  git clone --single-branch --branch main https://github.com/overment/limen "$copy" &&
  expected=$(git -C "$copy" rev-parse --verify refs/remotes/origin/main) &&
  printf '%s\n' "$expected"
```

To pin a release instead, set `pin` to a release tag or full commit SHA. Run this block before installation. Do not use the updater on a pinned copy.

```sh
expected=$(git -C "$copy" rev-parse --verify --end-of-options "$pin^{commit}") &&
  git -C "$copy" switch --detach "$expected" &&
  printf '%s\n' "$expected"
```

**Local exercise.** From the root of a reviewed 1.0 checkout, confirm the version and compare the full SHA with the revision you reviewed. Only committed work is copied. The clone's `origin` is your local checkout; don't use the updater on this copy.

```sh
node bin/limen.ts version
expected=$(git rev-parse --verify HEAD)
printf '%s\n' "$expected"
copy="$HOME/.local/share/limen/app"
test ! -e "$copy" && test ! -L "$copy" &&
  git clone --no-local --single-branch . "$copy"
```

**For either source**, stay in the same shell. Compare the printed SHA with the revision you reviewed. If it differs, stop and check the source. The next block checks the installed SHA again before it runs the installer.

```sh
installed=$(git -C "$copy" rev-parse --verify HEAD) &&
  printf '%s\n' "$installed" && test "$installed" = "$expected" &&
  test ! -e "$HOME/.local/bin/limen" && test ! -L "$HOME/.local/bin/limen" &&
  "$copy/install"
```

Only after `install` reports it wrote the launcher, run:

```sh
export PATH="$HOME/.local/bin:$PATH"
hash -r
command -v limen
```

Stop unless the result is exactly `$HOME/.local/bin/limen`. Then run:

```sh
limen version
limen doctor --setup
```

Expect a 1.0 version and the short form of the same commit. The installer doesn't edit your shell profile. There's no `npm link` or dependency install for the watch. The [offline preview](setup/preview.md) should report both machine configuration and App entries absent. It's a plan, **not** a readiness check.

## 3. Give the host its own identities

[Create and install both Apps](github-apps.md) on just the disposable repository. **Keep the watch stopped until step 5**, even if a command suggests starting it. Substitute your actual repository slug below and stay in the same shell. Preview the setup without writing anything:

```sh
repo=octo/hello-limen
limen repo add "$repo" --review always --merge owner
```

A plan that needs confirmation exits with **2**. Read it. With the expected plan, run:

```sh
limen repo add "$repo" --review always --merge owner --yes
```

This writes machine configuration, creates labels and offers a setup PR as your GitHub CLI user. Read and merge that PR yourself. On the default branch check `.github/limen.json` explicitly: **`review: always`, `merge: owner`**. The command keeps an existing rule, even if you asked for a different one. A missing file has different defaults. Check `AGENTS.md` and `.github/limen.md` too.

For a real project, [initialize project knowledge](initialize.md) with your agent. The setup PR shows [one worked example](../templates/repository/prepare.body.md#give-the-next-run-a-product-decision). Skip this optional step for the exercise.

## 4. Choose one slot and check the engine

Edit the generated `~/.config/limen/config.json`. Keep your actual repository and any required paths. Replace the placeholders with your Pi provider, model and the absolute path of a private, writable runs folder. Create that folder **outside your home folder** so the sandbox can list its parent folders. This example serves the single place `desk`.

```json
{
  "repositories": ["octo/hello-limen"],
  "machine": "desk",
  "places": ["desk"],
  "runsFolder": "/PATH/TO/YOUR/RUNS",
  "engine": { "provider": "YOUR_PROVIDER", "model": "YOUR_MODEL", "thinking": "high" },
  "limits": { "mostRunsAtOneTime": 1 }
}
```

The first `repo add` created labels for the machine's default places. Editing the file doesn't create `run:desk` on GitHub. Preview the missing labels now. `--no-prepare` skips the setup PR:

```sh
limen repo add "$repo" --no-prepare
```

Expect the configuration to stay unchanged. If you see `Nothing to write.` (exit **0**), skip the next command. If the plan says to create `run:desk` (exit **2**), write the missing labels:

```sh
limen repo add "$repo" --no-prepare --yes
```

Resolve any errors before checking the machine and repository. **`--engine` calls your model and may cost money.**

```sh
limen doctor --repo "$repo" --engine --json
```

Don't rely on the exit status alone. Check the JSON before starting the watch:

- In the repository checks, look for **`id: labels`, `status: pass`** naming `run:desk`. Confirm both Apps are installed.
- In the top-level `checks`, look for **`id: engine`, `status: pass`**. A missing, failed or skipped probe isn't proof of a working model. Confirm the sandbox works, Node runs inside it and the runs folder is accessible.

Fix warnings before continuing. Some providers need a bridge; the watch doesn't load all your global Pi extensions. [Configuration details](reference.md#configuration-of-a-machine).

## 5. Run in the foreground

```sh
limen watch
```

Check the startup lines for the repository, `desk`, one slot and both App identities. Open this issue **yourself** in the disposable repository:

```markdown
Title: The README shows how to say hello

Add a short Hello section so a new reader can try one command.

## Done when

- The README includes a shell command that prints exactly `Hello, Limen!` and a newline.
- Run the command and report its output. End ready for review.

## Not in scope

No scripts, dependencies, workflows or changes outside README.md.
```

Add `review` and then `run:desk`. Don't add `fast`. Look for a branch `run/<issue number>`, a builder handoff, a PR from the builder App and a review by the **other** App. An issue may be quiet while work is running. Look at the watch output or the [lock ref](reference.md#daily-commands) before asking again.

Match the branch tip, PR head, any checks and the reviewer App's approval to the same commit. Open the diff and run the documented command yourself. Check that the PR waited for you. Merge only if you're happy with the result, then check the issue closed. **That** is the first successful exercise. If something fails, inspect the issue and the [failure guide](limitations.md) before retrying.

To stop work, use the `stop` label while the watch is running and wait for confirmation. Ctrl-C stops the watch, **not** a running engine. Once idle, stop the foreground watch. Only then consider a [login service in step 5](../README.md#install-and-setup).
