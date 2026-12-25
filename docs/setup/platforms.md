# Which machine should run Limen?

For an always-on [Linux VPS](../deployment/vps.md), try Ubuntu first. Check the image as the user who will run the watch. No test here covers this alpha from a fresh OS through retirement.

**From Windows:** administer a trusted remote Mac or Linux worker over SSH. Keep Pi, both App keys and the watch there. In GitHub, label a trusted private issue `review` then `run:<place>` for that worker. Inspect the PR and review in your browser. You don't need a local worker.

## Evidence by worker host

| Host | What was verified | What remains to check |
| --- | --- | --- |
| macOS | **Measured:** real Pi with commands isolated by `sandbox-exec` on 26.5.2. Four watches completed a warm handover on December 15, 2026. | **Unknown:** fresh install, current LaunchAgent across logins and live rollback. |
| Ubuntu | **Measured, December 1, 2026:** 24.04, kernel 6.8, bubblewrap 0.9.0. Isolated commands and project checks, no model. **Reported December 21, 2026:** a live build, independent review and merge on one configured Ubuntu 24.04 VPS. | **Unknown:** stock image policy, recovery after reboot and live update. |
| Debian | **Guidance:** [VPS prerequisites and namespace probe](../deployment/vps.md). | **Unknown:** the whole checklist. Ubuntu results don't transfer. |
| WSL2 | **Unknown:** no guest results. | [Test isolation and uptime separately](#wsl2-trial). |
| Native Windows | **Unsupported** as a worker: no [platform sandbox](../../extension/sandbox-settings.ts), [process inventory](../../host/process.ts) or [update service](../../machine/update-service.ts). | Use a remote worker, not an unsandboxed fallback. |

Doctor ran on Mac and Linux. Earlier services on Mac and Ubuntu used Node directly, not today's launcher. Real PRs and approvals don't verify a particular OS image.

**CI only:** [model-free checks](../../.github/workflows/check.yml) run on `ubuntu-24.04` and, on manual request, `macos-latest`. The Linux job installs bubblewrap and sets `kernel.apparmor_restrict_unprivileged_userns=0` if that setting exists. Don't copy that change to a worker. [Check the worker's own policy](../deployment/vps.md#where-did-the-probe-fail).

## Common acceptance checklist

Use the [first task](../getting-started.md) with one worker, a disposable private repository, `review: always` and `merge: owner`.

1. **Install and doctor.** Match `limen version` to the reviewed checkout. Under the worker account, run `limen doctor --repo octo/hello-limen --engine --json` (substitute your repository; model calls may cost money). Check the rule and both App installations. Require `labels`, `context`, `sandbox`, `node-inside`, `runs-folder` and `engine` to pass. Confirm the sandbox is `bwrap` on Linux or `sandbox-exec` on macOS. Exit zero isn't enough.
2. **Isolation.** Run `npm ci && npm run check` in a separate checkout of that revision on the host. Confirm the [sandbox tests](../../test/sandbox-rules.test.ts) for your OS passed rather than [skipped](../../test/sandbox-runs.ts): commands can commit but cannot read the decoy home or write the record. [Install](../../test/install.test.ts), [doctor](../../test/limen-doctor.test.ts) and [review](../../test/watch-review.test.ts) fixtures use temporary files or fakes.
3. **Foreground.** With `limen watch`, verify the task command and output in the private `record/engine.jsonl`. Check the origin for machine, sandbox and model. Find the builder App's handoff and PR. Match the branch tip, PR head, any checks and the separate reviewer App's verdict to one SHA. Confirm the PR waits for you. [Save evidence early](../reference.md#what-can-actually-expire): a clean `work/` can disappear after publication, before merge. The whole attempt can expire seven days after `record/over`.
4. **Unattended work.** Stop the idle foreground watch before testing the [login service](../../README.md#install-and-setup). Mac `limen.watch` needs a GUI login. Linux `limen-watch.service` needs a systemd user manager and lingering for boot without login. Verify paths and model access outside your shell. After logout, login, service restart and reboot, record when polling resumes. Prove each claimed mode with a fresh reviewed task.
5. **Update and rollback.** Follow [Update](../reference.md#update) only on a trusted service installation, never the local exercise copy. Standard [Mac releases](../../machine/release.ts) switch `current` between pinned trees without draining compatible runs; rollback needs the last release pair and retained tree. Linux drains and fast-forwards in place; rollback needs the matching reflog. Both [Mac](../../test/immutable-release.test.ts) and [in-place](../../test/limen-update-apply.test.ts) tests simulate services. Before rollback, verify record compatibility and no unfinished work. Verify the running build and fresh publication after each switch.
6. **Retire.** Drain without restarting the watch. Ctrl-C doesn't stop engines. Check for unfinished work, verify publication on GitHub and preserve uncertain work privately. Once clear, disable and remove the service before removing the installation. Review backups and [revoke dedicated access](../github-apps.md) separately.

## WSL2 trial

Use one disposable distribution, revision and private repository. Record Windows, WSL, kernel and distribution versions. Use Linux tools on the guest filesystem, not a Windows mount. Require the [bubblewrap probe](../deployment/vps.md), isolation and [process cleanup](../../test/left-processes-sandbox.test.ts) to pass before testing foreground publication. Test unattended work only with a systemd user manager. After closing the last terminal, signing out of Windows and rebooting, check GitHub from another device before reopening WSL. Report each case separately.

## Result to copy

```text
Date | limen version + commit | OS/build, kernel, architecture, fresh or existing
Sandbox/version + policy | Node, Pi, provider/model | foreground or service
Pass/fail/not run: install, doctor, isolation, PR/review SHA, login/logout, restart, reboot, update, rollback, retirement
Evidence (redacted links, real or simulated) | skips, gaps and next check
```
