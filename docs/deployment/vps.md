# A Linux VPS

A small dedicated Linux host makes sense when you want work to continue with your laptop closed. Check the [worker host evidence and acceptance checklist](../setup/platforms.md) before choosing an image. Try the [first task](../getting-started.md) before turning the watch into a service.

1. Use a dedicated, unprivileged user with a persistent home and room for separate checkouts and build output. Don't colocate deployment credentials, a Docker socket or unrelated services under that account. The watch polls GitHub; it doesn't need a public web port.
2. Install Node 24+, Git, `gh`, Pi and bubblewrap. For example, on Debian or Ubuntu the sandbox package is `bubblewrap`. Check the **actual host** as the service user:

   ```sh
   bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc /usr/bin/true
   ```

   If this fails, inspect the host's namespace policy or choose a compatible machine. Don't disable host protections or use an unsandboxed fallback. This probe is not a full sandbox test.
3. Install from a trusted checkout as in the [local guide](../getting-started.md#2-install-this-version). Set up Pi authentication for that user. Don't depend on an SSH agent or a laptop keychain being present after logout.
4. For a fresh pair of Apps, run `limen apps create --owner octo --port 8765` on the VPS. For organization ownership include `--organization example-org`. On the computer with the browser, forward that same loopback port:

   ```sh
   ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 worker@example.org
   ```

   Use the printed links in that browser. Close the tunnel after both callbacks. [Install both Apps](../github-apps.md). For an existing pair, provision the keys through a trusted channel instead of creating duplicates.
5. Prepare a private test repository on your laptop. Once the setup PR has landed and both Apps are installed, use `limen repo add octo/hello-limen --no-prepare` on the VPS, then repeat with `--yes` after reading the plan. No personal `gh` login is needed there. Choose a unique place like `vps`, start with one slot, and check `limen doctor --repo octo/hello-limen --engine --json`.
6. Run `limen watch` in the foreground. Assign `run:vps` only after verifying the rule and both identity checks. Wait for a reviewed PR. Stop the foreground watch when idle before enabling the [systemd user service in step 5](../../README.md#install-and-setup).

For unattended operation, verify the user manager survives logout, the service sees the intended `PATH`, and a fresh test task completes after reconnecting. Check `systemctl --user status limen-watch.service` and the watch log. A running service isn't proof of a successful GitHub poll or model call. Budget disk, model use and host costs separately.
