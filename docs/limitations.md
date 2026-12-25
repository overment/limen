# What I trust, and what I check myself

## Before the first task

I trust the machine account, Pi and its explicitly loaded extensions, the configured model provider, repository administrators, the protected base branch and the checks that can report on a commit. Review those before delegating. The sandbox is for tools. It isn't a VM around Pi, the host or the provider. A networked tool can send data out or fetch untrusted text. Don't put secrets in the checkout, a shared cache, project text or a folder you expose to commands. Don't let a model follow arbitrary instructions from public links.

The host holds both App keys. A second model context is useful for review, but it doesn't create an independent security boundary. Protect the default branch and restrict who can update run branches and check results. Repository policy is not GitHub branch protection. Start with manual merge and never treat an approval as deployment authorization.

## Reports and tasks

**Keep public reports separate from work.** My default is to leave the public repository out of the watch and manually reproduce useful reports in a separate trusted project. No bridge, automatic relabelling or automatic copying of text. Don't give a bot that reads public input your owner login.

**The watch requires a pinned owner outside private repositories.** Set `taskOwnerIds` on each machine. The owner must write and label a separate issue. A label or reply cannot turn a report into a task. Use a new owner comment, not an edit. The reviewer App reviews the change. The owner merges it by hand. In a private repository without a pin, people with write access can still assign and steer work.

Use a private project where you trust the participants. Install the Apps only on the repositories they need. Check other bots, wake workflows and CI separately. If a repository starts accepting outside reports, keep it out of the watch and use a separate private project for tasks.

[How Limen reads and claims an issue](how-it-works.md) · [How to report a problem](../CONTRIBUTING.md)

## Failure is part of the workflow

| What you see | Check before taking action |
| --- | --- |
| No progress | Is the host awake, polling successfully and serving the requested place? Check slots, drain, `stop`, `needs-owner`, model access and lease age. No trace doesn't mean idle. |
| Engine finished, no PR | Compare the local commits, remote branch, issue handoff and open PRs. Preserve any local-only work outside the runs folder before [expiry](reference.md#what-can-actually-expire). Don't force-push, erase a lock or blindly retry creation. |
| Conflict after a fix | Compare the branch tip, PR head and check SHAs. Wait if they disagree. |
| No reviewer | Confirm the reviewer App installation and the current head. Skipped, neutral or absent checks are not proof that tests ran. |
| Disk filling up | [Preview retention](reference.md#preview-workspace-retention). [Cleanup](reference.md#what-can-actually-expire) removes clean published workspaces and expires ended runs after seven days. Rescue unpublished work before expiry. The [disk guard](reference.md#disk-reserve-for-new-work) pauses claims but does not reserve storage. |

Concurrency and time limits are not a spending cap. Retries, reviews and model probes consume capacity. Keep a provider-side budget and inspect repeated failures. Local records and optional traces aren't substitutes for verifying publication.

## Versions and updates

0.1 and this alpha use `limen` for different systems. Keep them on separate accounts or hosts. Don't overlay their launchers, services, configurations, keys or running tasks. There's no tested in-place upgrade from 0.1. For an earlier 1.0 with a different entry point, [stop before even an update preview](../MIGRATION.md#earlier-10-installations).

`limen update` tracks `origin/main`, not a release tag. It fetches and runs a staged compatibility check; even a check requires trusting that source. For a public GitHub HTTPS source use [the anonymous pinned update](reference.md#update) on **both** preview and apply. Without `--public`, an HTTPS GitHub origin and a stored builder App still select an installation token for the source repository. **Don't broaden App access to update.** Keep the first installation isolated. Tests with local Git and simulated services aren't a live migration rehearsal or a reason to switch today.
