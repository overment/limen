# A Linux VPS

A small dedicated Linux host makes sense when you want work to continue with your laptop closed. Check the [worker host evidence and acceptance checklist](../setup/platforms.md) before choosing an image. Try the [first task](../getting-started.md) before turning the watch into a service.

1. Use a dedicated, unprivileged user with a persistent home and room for separate checkouts and build output. Don't colocate deployment credentials, a Docker socket or unrelated services under that account. The watch polls GitHub; it doesn't need a public web port.
2. Install Node 24+, Git, [GitHub CLI](https://cli.github.com/), Pi and bubblewrap. As the worker, check that `gh api --help` lists both `--paginate` and `--slurp`. `limen repo add` and `limen doctor` use them together to read all pages of labels. If either is missing, update `gh` before continuing.
3. On Debian or Ubuntu the package is `bubblewrap`. Run the [doctor probe](../../machine/check-sandbox.ts) as the worker, without `sudo`:

   ```sh
   /usr/bin/bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc /usr/bin/true
   ```

   Expect exit zero. This tests namespace creation and the `/proc` mount, not the [full sandbox](../../extension/sandbox-bwrap.ts). If it fails, [diagnose the failure](#where-did-the-probe-fail) before continuing.
4. [Install Limen](../getting-started.md#2-install-this-version) from a trusted checkout. Set up Pi authentication for the worker. Use a Pi version that accepts `--no-context-files` and `--append-system-prompt`: [a run](../../host/engine.ts) uses both, but the [engine probe](../../machine/check-engine.ts) doesn't. Don't depend on an SSH agent or a laptop keychain after logout.
5. Create a disposable private repository with an initial commit and Issues enabled. Substitute your login, repository and SSH destination below. For a fresh pair of Apps, run `limen apps create --owner octo --port 8765` on the VPS. For organization ownership add `--organization example-org` with your organization name. On the computer with the browser, forward the same loopback port:

   ```sh
   ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 worker@example.org
   ```

   Use the printed links in that browser. Close the tunnel after both Apps are stored. [Install both Apps](../github-apps.md) on just the test repository. For an existing pair, skip creation and provision `apps.json` and the keys through a trusted channel.
6. In the browser, open a setup PR that puts `{"review":"always","merge":"owner"}` in `.github/limen.json`. Review and merge it. Verify the file on the default branch. On the VPS, skip the setup PR with `--no-prepare`. Without a personal `gh` login this uses the builder App. Preview the plan:

   ```sh
   limen repo add octo/hello-limen --no-prepare
   ```

   If the plan asks for confirmation (exit 2), read it and repeat with `--yes` to apply it. Use [the configuration example](../getting-started.md#4-choose-one-slot-and-check-the-engine) with `vps` instead of `desk`: set one slot, the model and a private `runsFolder` outside your home. **Repeat the plan after changing `places`** and apply it if `run:vps` is missing.
7. Run `limen doctor --repo octo/hello-limen --engine --json` (model calls may cost money). Check [doctor and isolation](../setup/platforms.md#common-acceptance-checklist) and confirm `labels` passes for `run:vps`. Start `limen watch` in the foreground. On the [test issue](../getting-started.md#5-run-in-the-foreground), add `review` first, then `run:vps`. Leave `fast` off. Verify the review on the PR head and that the PR waits for you to merge it.

Stop the idle foreground watch before enabling the [systemd user service in step 5](../../README.md#install-and-setup). Check `systemctl --user status limen-watch.service` and `~/.local/share/limen/watch.log`. Verify the service has the intended `PATH` and the user manager survives logout. Send a fresh test task while logged out. A running service isn't proof of a successful GitHub poll or model call.

## Update a system service

For an existing **system** unit, use the [administrator script](../../bin/update-system.ts), not `limen update --yes` (the Linux CLI controls a user unit). This path has tests with simulated services, not a server trial.

**It needs an installation on `main`** that a fast-forward can move to the tip of its GitHub origin. An installation from a bundle or a private snapshot stands on a commit with no branch, and the script refuses it. Such a server needs the same steps by hand: stage the new version beside the old one, run its `limen doctor --engine` with the real configuration, drain, save the configuration, stop, switch, start, and check that the new watch polls each repository before you trust it. Prepare the way back first.

- Check `systemctl --system cat limen-example.service` and its drop-ins. The administrator owns the unit. It must run as `User=limen`, with the watch itself as `MainPID`, using the worker's absolute launcher, Node and checkout as in the [user template](../../templates/service/limen-watch.service). Keep the worker unprivileged. Use the standard `~/.local/share/limen/app` and `~/.config/limen/config.json` under that account, without path overrides. Set `runsFolder` there, for example `/srv/limen/runs`. Check that the running watch has accepted this configuration.
- Read [update and recovery](../reference.md#update), including the [entry check](../../MIGRATION.md#earlier-10-installations). Review the exact GitHub `main` tip and record compatibility. Require a clean installed `main` (including ignored files), a watch with a startup receipt, and a target with the guarded system restart. Keep other writers, restarts and configuration changes out of the update window.
- Use a separate, reviewed copy of the tooling tree, e.g. `/opt/limen-tools`, readable by the worker but writable only by the administrator. **Never run code from the worker's checkout as root.** Use a trusted system Node 24+ matching the launcher's Node. The script runs `systemctl --system` for status, stop and start of the named unit only. `/usr/sbin/runuser` runs the worker side, including Git, candidate execution, backup and recovery. No privilege grant to `limen` is needed.

In the administrator's shell substitute the account, full unit name, source and full lowercase 40-digit commit. This example uses a public source. For a private source omit `--public` on **both** calls and check the worker's builder App access to the source.

```sh
pin='octo/limen@SHA'
/usr/bin/node /opt/limen-tools/bin/update-system.ts --user limen --unit limen-example.service --public --pin "$pin"
```

Preview reads local state and unit status only. Check both commits, the runs path and live or unfinished runs. Exit 2 means a change is proposed, not that the source or candidate has been verified. Exit 0 means the target is already running. On 1 investigate before continuing. Only after approval repeat the same command with `--yes`:

```sh
/usr/bin/node /opt/limen-tools/bin/update-system.ts --user limen --unit limen-example.service --public --pin "$pin" --yes
```

Apply fetches and checks the exact tip and stages the candidate against the worker's configuration. It refuses an existing drain. It drains for at most `mostRunMs` plus five minutes, saves a private `config.json.*.before-update` beside the file, stops the unit, rechecks work and fast-forwards. A timeout or Ctrl-C during the wait removes the update's drain without stopping the old watch. Once the stop is requested, let the switch or recovery finish. The replacement stays drained until its PID, runs lock and startup commit agree for five seconds and one tick polls every configured repository (two-minute startup limit). Check publication separately.

A failed launch or missing poll triggers a stop and recovery of the previous commit and configuration. Look for confirmation of the old watch holding the runs folder. Even successful recovery exits 1. After an interruption or unconfirmed recovery, **do not just rerun**. Check the unit, actual HEAD, startup receipt, work, backup and any `.changed` copy. New work, a changed drain or uncertain shutdown can block automatic recovery. Keep `.system-update` and `.drain` in the runs folder until the administrator has ruled out a live updater and reconciled the installation. Clearing the guard and drain can admit work. Rollback cannot undo published actions or expired files.

## Allow a team to start work in one private repository

This is a **separate trust change**, not an update step. Only do it in a private repository. Every person with write access can then start and steer runs and spend the machine's model budget. Edited issues count too: check existing assignments before restarting. The repository's review and merge rules apply instead of the owner-only task restrictions. Public and internal repositories still require a pinned owner.

1. On every machine serving the repository, [drain the running watch](../reference.md#update), wait for unfinished work to publish, stop the unit and verify no work slipped in. Keep it stopped during the edit.
2. As the worker, save a private copy of `config.json`. Remove just the exact `octo/hello-limen` entry from `taskOwnerIds`, not from `repositories`. For example, `{"octo/hello-limen":4711,"rook/beta":8123}` becomes `{"rook/beta":8123}`. Keep the old numeric ID. Check `limen doctor --repo octo/hello-limen`.
3. After all machines agree, have the administrator start the units. A restart is required and normally clears the drain. Check each startup and a fresh poll. To undo, repeat the drain and stop, put the saved mapping back on every machine, check and restart. This does not revoke work already done.

## Where did the probe fail?

**In the worker's shell:** check that `/usr/bin/bwrap` exists. If it cannot create a user namespace on Ubuntu 24.04, ask the administrator to look for an AppArmor denial for that executable in the kernel log. If confirmed, ask for a policy exception scoped to `/usr/bin/bwrap`, not to every program on the host. Keep the system-wide restriction enabled. A failed probe alone doesn't identify AppArmor as the cause.

**Only under systemd:** compare `systemctl --user cat limen-watch.service` with the [supplied unit](../../templates/service/limen-watch.service). Repeat the probe as the same user in a test unit with the same restrictions. If bubblewrap reports `Operation not permitted` mounting `/proc`, check whether the unit or a drop-in masks or locks mounts under `/proc`. Review `ProtectKernelTunables` and `ProtectKernelLogs` with the administrator. The supplied unit sets neither. Don't turn off hardening on the strength of that error alone.

If the worker can't run the sandbox under the host's policy, choose another host. Don't run without isolation.
