# Apps: the two GitHub Apps and their tokens

Limen writes to GitHub as two GitHub Apps: the builder and the reviewer. The command `limen apps create` (`node bin/limen.ts apps create`, or `npm run limen -- apps create`) creates both through GitHub's manifest flow. Its code is `apps/create.ts`. `apps/token.ts` makes a short-lived token for an App. The code is in `apps/`, and each rule on this page has a test in `test/apps-*.test.ts`.

**ran**: `limen apps create` made both Apps on the real GitHub, for a personal account. The ids of the Apps are in `apps.json` of the configuration folder. `limen watch` writes as the builder App ("How a run gets its token" below). The tests run the whole flow against a fake GitHub on `127.0.0.1`.

## What the owner does

```
node bin/limen.ts apps create --owner <login> [--organization <name>] [--port <n>]
```

1. Run the command. It starts a small web server on `127.0.0.1` on a free port (or on `--port`), prints one line that names the owner of the new Apps, two local links and the steps, and waits. It opens no browser.
2. Open the first link (`/start/builder`) in your own browser. The page shows the manifest of `limen-builder-<owner>` and one button. Press it. The browser sends the manifest to GitHub.
3. On GitHub, check the App and press "Create GitHub App". GitHub sends the browser back to `http://127.0.0.1:<port>/callback`.
4. The last page names the App, its id and its install link. The command prints the same line.
5. Do steps 2 to 4 with the second link (`/start/reviewer`).
6. Open each install link, and install the App on the repositories that Limen works on.

The command ends when both Apps are stored, and then prints the name, id and install link of each. It also ends after a time limit (45 minutes by default), with an error that names the App that is missing. In both cases the server closes. A second run asks only for an App that is not in `apps.json` yet.

With `--organization <name>`, the form goes to the settings of the organization, so the organization owns the Apps. Without it, the personal account `--owner` owns them. Apps made with `--owner` alone install only on that personal account. Repositories of an organization need `--organization <name>`. The command prints one line that names the owner, a personal account or an organization, with these two sentences, and its usage holds them too (`WHERE_THE_NEW_APPS_INSTALL`, `apps/create.ts`): **tests** (`test/apps-flow.test.ts`). The rule holds while an App is private, as the manifest makes it; "Facts taken from GitHub's pages" names its source.

**In an SSH session** (**tests**, `test/apps-flow.test.ts` and `test/apps-create.test.ts`; not run on a real headless server): the server listens on `127.0.0.1` of the machine of the command, so a browser on another machine reaches the links, and the redirect of GitHub to `/callback`, only through a tunnel on the same port. After the steps with the links, the command prints the line of that tunnel with the port that the server is bound to: `ssh -L <port>:127.0.0.1:<port> <host>`. `<host>` stays as it is: it is the name that the owner gives `ssh` for this machine, which the command does not know. The owner runs the line on the machine of the browser, and then opens the links there. `bin/main.ts` passes the fact `ssh`, which is true when the variable `SSH_CONNECTION` is set; no file of `apps/` reads an environment variable. The command prints no tunnel line when it shows no local link, because both Apps are stored.

## Permissions

| Permission | Builder | Reviewer | Why |
|---|---|---|---|
| `contents` | write | write | The builder pushes the branch `run/<issue>` and creates, moves and deletes the lock of an issue, `refs/limen/lock/<issue>`, with `git push`. The reviewer reads the code, and it needs write access so that its approval counts (below). |
| `issues` | write | read | The builder writes comments, also the comment that ends a run, and labels. The reviewer reads the issue that a pull request closes. |
| `pull_requests` | write | write | The builder opens a pull request and comments on it. The reviewer submits a review. |
| `metadata` | read | read | Read access to the repository itself. The manifest names it, so no App depends on a default of GitHub. |
| `checks` | read | read | Code reads the checks and the combined status of a head before a review and before a merge. This row is the read of the check runs (`repos/<repo>/commits/<sha>/check-runs`). |
| `statuses` | read | read | Code reads the checks and the combined status of a head before a review and before a merge. This row is the read of the combined status (`repos/<repo>/commits/<sha>/status`). |

Why the reviewer has `contents: write` (decided by the owner on 2026-11-21): GitHub counts an approval for a required review only when the reviewer has write access to the repository. Seen on GitHub on 2026-11-21: with one required review on `main`, the approval of the reviewer App with `contents: read` did not count ("At least 1 approving review is required by reviewers with write access").

What this costs: the token of the reviewer App can push code and create references, as the token of the builder can. The model of a run never holds a token; only host code does, so a reviewer run still cannot push. Code of the host that runs with the reviewer token can.

So the builder App can merge a pull request that the reviewer App approved, and it cannot merge a pull request with no approval when the branch requires a review.

`checks` and `statuses` came later than the other rows, because merge by code reads the checks of a pull request. The manifest asks for both, so `limen apps create` gives the permissions to a new App at once, and its first installation has them. The manifest flow only creates an App: it changes no App that exists. An App that exists gets a new permission when its owner adds it on the App page ("Permissions & events"). GitHub then asks each installation of that App to accept the new permission, and the permission does not work on an installation until its account accepts it. Without the two permissions, an App cannot read the checks of a private repository. The watch also reads the annotations of a failed check run. Code expects `checks: read` to cover them, and no token of an App tested that on GitHub yet.

No App has `workflows`, `administration`, `secrets` or `actions`. A run must not change a workflow, the settings or the protection of a repository, or a secret. A test fails when a manifest holds any permission outside this table.

The manifest makes both Apps not public. The owner of Apps of a personal account makes them public on GitHub, so that an organization can install them. Both subscribe to no event and have a webhook that is not active (`hook_attributes.active` is `false`). The loop of Limen polls GitHub; it needs no webhook.

## Where the key is kept

- The private key (`pem`) goes from the answer of GitHub straight to the secret store. No output and no file keeps it.
- The store is the key folder, on macOS and on Linux ("The key folder" below); `bin/main.ts` names it. The name of a key is the name of the App as GitHub returned it.
- The App id, the slug and the name are not secrets. They go to `~/.config/limen/apps.json` (`host/limen-home.ts` names the place; never `~/.limen`, where an earlier version of Limen keeps its files). The file is written whole, under another name and then renamed.
- The client secret and the webhook secret in the answer of GitHub are dropped. Limen uses neither.

The key never goes to standard output, to an error message, to a page of the local server, to `apps.json` or to any file but its key file. A test runs the whole flow and searches the printed lines, the pages and every file in the config folder for a line of each test key, for "PRIVATE KEY" and for the client secret. A token is returned to the caller and never written; a test captures standard output and standard error during the call.

## The flow, as code

| Step | Rule |
|---|---|
| `GET /start/<app>` | A page with a form that posts the field `manifest` (the JSON of the manifest) to `<github>/settings/apps/new?state=<state>`, or to `<github>/organizations/<org>/settings/apps/new?state=<state>`. The state is 32 random bytes in hex, new for each page. The page has no script; the person presses the button. The manifest is escaped for HTML; a test sends a name with `"`, `<`, `>`, `&` and `'` and reads it back whole. |
| `GET /callback?code=…&state=…` | A state that this server did not issue, or that was used, is refused with 400 and reaches GitHub never. A state is used at its first callback, also when the exchange then fails. |
| The exchange | `POST <api>/app-manifests/<code>/conversions`, with no token. Any answer but 201 with `id`, `slug`, `name` and `pem` stores nothing, and the page and the command print the status and the message of GitHub. |
| The answer | The key goes to the store first, then the id to `apps.json`. The page names the App, its id and `<github>/apps/<slug>/installations/new`. |
| A key that the store refuses | The page says that GitHub created the App, gives the reason, and links the settings page of the App, where the owner can make a new key. Nothing goes to `apps.json`. |

`<github>` and `<api>` are parameters (`https://github.com`, `https://api.github.com`), so the tests use a fake GitHub on `127.0.0.1`.

## The token

- `appJwt(appId, privateKeyPem, now)` signs a JSON Web Token with RS256 through `node:crypto`. Claims: `iat` = now − 60 s, `exp` = now + 540 s, so the whole window is 600 s; `iss` = the App id.
- `installationToken({ appId, privateKeyPem, owner, repositories, api })` lists the installations of the App with the JWT (`GET /app/installations`, 100 on a page, page after page), takes the one whose account login is the owner (case does not matter), and asks for a token for the named repositories (`POST /app/installations/<id>/access_tokens` with `{"repositories": [...]}`). A repository is named without its owner, and a token names 1 to 500 of them; else it stops before any request.
- An error names the status and the message of GitHub, and never the JWT or the token.
- `tokenForRun({ role, owner, repositories, appsFile, store, api })` in `apps/token.ts` gives a run the token of its role. It reads the id of the App from `apps.json`, reads the key from the store under the name of the App, and returns the answer of `installationToken`. An App that `apps.json` does not name stops with an error that names the file and the command `limen apps create`, before any request. A key that the store does not hold stops with the reason of the store. A test captures standard output and standard error and the error messages, and finds no token, no line of a key and no JWT in them.
- `tokenForRun` and `limen watch` both call `tokenForStoredApp` with the App they read. It gets the key and asks for a token without reading `apps.json` again.

## How a run gets its token

`host/writer.ts` and `host/watch-hosts.ts`.

1. Before its first tick, `limen watch` reads `apps.json`. With no builder App in it, it starts nothing.
2. Each writer calls `tokenForStoredApp` for the builder, and for the reviewer when configured. The token names only repositories of one owner. Each App has its own list.
3. Each writer reads the bot user of the builder App once (`GET /users/<slug>[bot]`), for the login that a run mark must have and for the commit identity of the clone.
4. Each `gh` and `git` call of the run gets the token of its actor as `GH_TOKEN`, in the environment of that child process only.
5. Between ticks, a token that ends in less than 15 minutes is renewed. A failed renewal skips that tick.
6. Any failure at the start stops the command with one line and exit code 3: the App is not installed on the owner of the repository, its key is not in the store, or GitHub refuses. The command never falls back to the owner.

## The key folder

**tests** (`test/apps-file-store.test.ts`), and **ran** on a Linux machine in the cloud with made-up Apps (2026-12-01). `apps/file-store.ts` and `apps/key-file-rules.ts`. One file for each App in `~/.config/limen/keys` (`limenPlacesOf(...).keys`, so `XDG_CONFIG_HOME` moves it): the name is the name of the App, encoded for a file name (`encodeURIComponent`), with `.key`; the content is the PEM text of the key.

- The folder has mode 700 and each file mode 600, and both belong to the user. A put makes the folder with 700 when it is missing; it never makes a wider folder narrower: it refuses it, with the `chmod` to type.
- A file is written whole: a temp file in the folder, opened with `O_CREAT | O_EXCL | O_NOFOLLOW` and mode 600 at its creation, then a rename.
- A read refuses a folder or a file that is a link, is not a folder or a file, belongs to another user, or that the group or others can read or write; it opens the file with `O_NOFOLLOW` and refuses it when it is not the file that it checked. No message quotes a key: each error path of the test searches the message for each line of the key and "PRIVATE KEY".
- The doctor names this store as "the key folder <folder>".

**The invariant:** a key of an App is read by no user but the owner of the folder, and by no command of a run. What protects it: the modes, against another user of the machine; on a Mac the profile of `sandbox-exec`, which denies each read in the configuration folder (`@HIDDEN@`; `test/sandbox-rules.test.ts` reads a key file from inside and is refused); on Linux the sandbox `bwrap`, which never binds the configuration folder and covers it with an empty folder when a read-only folder holds it. What does not: any program that runs as the same user outside the sandbox, for example Pi, the bridge, or a tool that the owner starts. So the machine should be one that only Limen uses.

**Copy the files to the machine.** You can put them in place by hand or with `scp`. Both `limen doctor` and `limen watch` read these two kinds of file directly:

- `~/.config/limen/apps.json`: `{"builder": {"id": <App id>, "slug": "<slug>", "name": "<name>"}, "reviewer": {…}}`, the reviewer optional;
- `~/.config/limen/keys/<name>.key`: the `.pem` file that GitHub gave for the App, under the name of the App (`encodeURIComponent`, so `limen-builder-octo.key`), mode 600, in the folder of mode 700.

If a key is missing, Limen reports the required path and mode. If the permissions are too broad, Limen refuses the file and prints the `chmod` command. It does not change permissions on files it did not write.

## Facts taken from GitHub's pages

Read on 2026-11-21 with `curl`.

From "Registering a GitHub App from a manifest" (https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest):

- The flow has three steps: a POST to GitHub, the redirect back, and the exchange of a temporary code. All three steps must end within one hour.
- The POST goes to `https://github.com/settings/apps/new` for a personal account, or to `https://github.com/organizations/ORGANIZATION/settings/apps/new` for an organization. The manifest is a JSON-encoded string in the parameter `manifest`. The `state` parameter is "an unguessable random string", against cross-site request forgery. The examples put `state` in the query of the form action.
- The person can edit the name of the App on GitHub's page. **Changed the design:** Limen stores the key and the ids under the name that the exchange returns, not the name of the manifest. A test renames the App in the fake GitHub.
- Manifest fields: `url` is required. In `hook_attributes`, `url` is required and `active` is `true` by default. **Changed the design:** the manifest sets `active: false`, and gives the homepage as the webhook URL.
- After "Create GitHub App", GitHub redirects to `redirect_url` with `code`, and with `state` when one was sent.
- The exchange is `POST /app-manifests/{code}/conversions`. The answer holds the id, the `pem` and the webhook secret. The endpoint has a rate limit.

From "Making a GitHub App public or private" (https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private), read on 2026-12-11:

- "Private GitHub Apps can only be installed on the user or organization account of the app owner." So an App of a personal account, which the manifest makes private, installs on no organization until its owner makes it public or creates the Apps with `--organization`.

From "REST API endpoints for GitHub Apps" (https://docs.github.com/en/rest/apps/apps):

- "Create a GitHub App from a manifest": success is 201; errors are 404 and 422. The example answer also holds `slug`, `name`, `client_id`, `client_secret` and `webhook_secret`. **Changed the design:** Limen keeps `id`, `slug`, `name` and `pem`, and drops the two other secrets.
- The examples send `X-GitHub-Api-Version: 2026-03-10` and `Accept: application/vnd.github+json`. Limen sends both.
- "List installations for the authenticated app": `GET /app/installations`, with a JWT. `per_page` is at most 100. Each item has `id` and `account.login`. **Changed the design:** Limen reads page after page.
- "Create an installation access token for an app": `POST /app/installations/{installation_id}/access_tokens`, with a JWT. The body field `repositories` names up to 500 repositories. Success is 201 with `token` and `expires_at`. A token expires one hour after it is made. Without `permissions` in the body, the token has all the permissions of the App.
- "List check runs for a Git reference" (https://docs.github.com/en/rest/checks/runs) needs the repository permission "Checks" (read), and "Get the combined status for a specific reference" (https://docs.github.com/en/rest/commits/statuses) needs "Commit statuses" (read). Each works with no permission only for public resources. Read on 2026-12-10.
- Since 27 April 2026, GitHub rolls out a new token format (`ghs_APPID_JWT`), which is longer than 40 characters. Limen does not check the length of a token.

From "Modifying a GitHub App registration" (https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration), read on 2026-12-10:

- "When you add new repository or organization permissions for an app, each account where the app is installed will need to approve the new permissions." GitHub sends an email to each organization owner or user. "Updated permissions won't take effect on an installation or user authorization until the new permissions are approved."

From "Generating a JSON Web Token (JWT) for a GitHub App" (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app):

- The JWT is signed with RS256. `iat` is best 60 seconds in the past, against clock drift. `exp` is at most 10 minutes in the future. `iss` is the client ID or the App ID; GitHub recommends the client ID.
- A JWT goes in `Authorization: Bearer <jwt>`.

## Not verified on the real GitHub

The flow ran on the real GitHub for a personal account. Not verified:

- That the form asks the person to sign in when the session cookie does not come with a cross-site POST.
- The longest name that GitHub allows for an App. `limen-reviewer-<owner>` is the longer name; the person can shorten it on GitHub's page, and Limen stores what GitHub returns.
- That the account login of an installation is the organization for `--organization`: no token for an installation on an organization was asked for yet.

## What the owner must do

1. Run `node bin/limen.ts apps create --owner <login>` (add `--organization <name>` for an organization). In an SSH session, run the `ssh -L` line that the command prints on the machine of your browser first.
2. In your browser: open the first link, press the button, and press "Create GitHub App" on GitHub.
3. The same for the second link.
4. Open each install link and install the App on the repositories of Limen.
