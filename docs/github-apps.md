# Your GitHub Apps

You create two private Apps under your own account or organization. You don't install mine. Limen polls GitHub, so you don't need a public callback server or an incoming webhook for normal operation.

For a personal repository, replace `octo` with your GitHub login:

```sh
limen apps create --owner octo
```

For a repository owned by an organization, **instead** run the following with the appropriate permission in that organization:

```sh
limen apps create --owner octo --organization example-org
```

A private App belongs to the account that can install it. Don't make personal Apps public to work around an ownership mismatch. The current store holds one builder and one reviewer, not a catalog of pairs. Use separate OS users or hosts for separate owners with different pairs. Running the command again fills missing roles, not a second set.

## Create is not install

1. The command starts a temporary server on `127.0.0.1` and prints two local links. Use the same browser session you use to administer the target account. For a remote machine, [forward the port](deployment/vps.md) first.
2. Open each link, inspect its manifest, and confirm creation on GitHub. GitHub redirects the browser to the local server. Keep that terminal open until **both** Apps are stored.
3. Follow each installation link. Choose **only selected repositories**, initially just your private test repository. Verify that both installations cover it. Creating an App doesn't grant access to any repo.
4. Check the owner, permissions and installation in GitHub. For your first task, [add the repository](getting-started.md#3-give-the-host-its-own-identities) before running `limen doctor`. If you change permissions later, the installation must also accept the change. Existing tokens may still reflect the old grant.

## What each identity can do

| GitHub permission | Builder | Reviewer |
| --- | --- | --- |
| Contents | Write | Write |
| Pull requests | Write | Write |
| Issues | Write | Read |
| Metadata, checks and commit statuses | Read | Read |

The builder publishes branches, locks, comments and PRs. It merges only when policy allows. The reviewer submits a verdict on a specific commit. **The reviewer key is not read-only.** GitHub required write access for a review to count in my protected-branch test. The host restricts how Limen uses that identity; anyone who obtains the key isn't bound by those restrictions. Neither manifest asks for workflows, actions, administration or secrets.

The watch uses short-lived installation tokens. It doesn't need your interactive `gh` login. Preparing a repository with a PR does. On subsequent machines `--no-prepare` skips the PR; without a personal login it uses the builder App.

## Where the keys live

`~/.config/limen/apps.json` identifies the Apps. `~/.config/limen/keys/` contains the private keys. Protect the directory with mode `0700` and key files with `0600`. The host and other unsandboxed processes running as that user are trusted. Never put keys in a repository, prompt, screenshot, command variable or bug report.

One pair can work across several trusted machines. Each new copy extends the trust boundary to that machine and its backups. Prefer limiting installations over distributing a powerful key everywhere. If you suspect exposure, suspend the installation, revoke the affected key, check GitHub activity and replace it on each authorized machine. Don't assume deleting a local file revoked it.

[Manifest flow, storage and token details](../spec/apps.md) · [Return to the first task](getting-started.md#3-give-the-host-its-own-identities)
