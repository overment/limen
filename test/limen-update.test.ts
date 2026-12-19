import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { timeWithOffset } from "../host/clock.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { commitFiles, gitIn, repositoryWith } from "./project-repository.ts";
import { putRun } from "./runs-world.ts";
import {
	GOOD_CONFIG,
	INSTALLATION_OF_THE_BUILDER,
	PROJECT_SECRET,
	PUBLIC_REPOSITORY,
	PUBLIC_URL,
	publicSource,
	remoteWithAnOlderAndThisLimen,
	stateOfTheCheckout,
	updateWorld,
	VERSION_OF_THE_OLDER_COMMIT,
} from "./update-world.ts";

const github = await fakeGitHubOfThisFile();
const remote = remoteWithAnOlderAndThisLimen();
const short = (commit: string) => gitIn(remote.bare, "rev-parse", "--short", commit);
const flat = (text: string) => text.replace(/\s+/g, " ");
const TOKEN_OF_THE_BUILDER = `ghs_FAKE-TOKEN-${INSTALLATION_OF_THE_BUILDER}`;
const URL_ON_GITHUB = "https://github.com/octo/limen.git";

test("a copy at the newest commit is up to date: limen update ends with 0, fetches with plain Git and stages nothing", async () => {
	const world = updateWorld(remote, { at: "newer", config: GOOD_CONFIG });
	assert.equal(await dispatch(["update"], world.parts), 0);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes(`current 1.0.0-test (commit ${short(remote.newer)})`), shown);
	assert.ok(shown.includes(`newest ${world.versionOfThisLimen} (commit ${short(remote.newer)}), the commit of`), shown);
	assert.ok(shown.includes("Fetched origin/main with plain Git, because no builder App is stored"), shown);
	assert.ok(shown.includes("- skipped New version The copy is up to date"), shown);
	assert.ok(shown.includes("Live runs (none)"), shown);
	assert.ok(shown.endsWith("This copy is up to date. "), shown);
	assert.deepEqual(readdirSync(world.tempFolder), []);
	assert.ok(world.calls.every(({ binary }) => binary === "git"));
});

test("a copy behind origin/main gets the plan: both versions, the count of commits, the check of the new version, and exit code 2", async () => {
	const world = updateWorld(remote, { at: "older", config: GOOD_CONFIG, builderApp: true });
	const before = stateOfTheCheckout(world.copy);
	assert.equal(await dispatch(["update"], world.parts), 2);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes(`current 1.0.0-test (commit ${short(remote.older)})`), shown);
	assert.ok(
		shown.includes(`newest ${world.versionOfThisLimen} (commit ${short(remote.newer)}), 1 commit after this copy`),
		shown,
	);
	assert.ok(shown.includes("✓ pass Fetch Fetched origin/main with plain Git, because the URL of origin is not"), shown);
	assert.ok(shown.includes("✓ pass Clean"), shown);
	assert.ok(shown.includes("✓ pass Fast-forward The copy is 1 commit behind origin/main"), shown);
	assert.ok(
		shown.includes(
			`✓ pass New version The new version (commit ${short(remote.newer)}) loads ~/.config/limen/config.json and ~/.config/limen/apps.json.`,
		),
		shown,
	);
	assert.ok(shown.includes(`An update is ready: 1 commit, to ${world.versionOfThisLimen}`), shown);
	assert.ok(shown.includes("No switch yet"), shown);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(readdirSync(world.tempFolder), [], "the temporary copy is removed on a pass");
	assert.equal(VERSION_OF_THE_OLDER_COMMIT, "0.9.0");
});

test("a missing candidate entry refuses before starting Node, but the fetch still moves origin/main", async () => {
	const { folder, commit } = repositoryWith({ "package.json": "{}", "bin/limen.ts": "" });
	const source = { bare: folder, older: commit, newer: commit };
	const world = updateWorld(source, { at: "newer", config: GOOD_CONFIG, builderApp: true });
	const before = stateOfTheCheckout(world.copy);
	const target = commitFiles(folder, { "bin/limen.ts": null });
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	assert.match(flat(world.script.shown()), /bin\/limen\.ts.*MIGRATION\.md.*fetch can change origin\/main/);
	assert.ok(world.calls.every(({ binary }) => binary === "git"));
	assert.equal(gitIn(world.copy, "rev-parse", "origin/main"), target);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(readdirSync(world.tempFolder), []);
});

test("a new commit that refuses an unknown field of the configuration ends with 1, shows its exact error, and leaves the checkout as it was", async () => {
	const world = updateWorld(remote, {
		at: "older",
		config: { ...GOOD_CONFIG, fieldOfAnOlderLimen: true },
		builderApp: true,
	});
	const before = stateOfTheCheckout(world.copy);
	assert.equal(await dispatch(["update"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes(`✗ fail New version The new version (commit ${short(remote.newer)}) does not start`), shown);
	assert.ok(shown.includes("Its limen watch ended with exit code 4 and printed:"), shown);
	assert.ok(
		shown.includes(
			`limen: ${world.places.configFile}: the field "fieldOfAnOlderLimen" is not known; the known fields are`,
		),
		shown,
	);
	assert.ok(
		shown.includes("No update can start: New version failed. No switch. A fetch can change origin/main."),
		shown,
	);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(readdirSync(world.tempFolder), [], "the temporary copy is removed on a fail");
});

test("a new commit that finds no builder App in apps.json ends with 1 and shows the error of its watch", async () => {
	const world = updateWorld(remote, { at: "older", config: GOOD_CONFIG });
	assert.equal(await dispatch(["update"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes("Its limen watch ended with exit code 3 and printed:"), shown);
	assert.ok(shown.includes(`${world.places.appsFile} names no builder App`), shown);
	assert.deepEqual(readdirSync(world.tempFolder), []);
});

test("a dirty copy ends with 1 and names the changed files, also when it is behind, and no new version is staged", async () => {
	for (const at of ["older", "newer"] as const) {
		const world = updateWorld(remote, { at, config: GOOD_CONFIG, builderApp: true });
		writeFileSync(join(world.copy, "package.json"), "{}\n");
		writeFileSync(join(world.copy, "note.txt"), "a note of a person\n");
		assert.equal(await dispatch(["update"], world.parts), 1, at);
		const shown = flat(world.script.shown());
		assert.ok(
			shown.includes("✗ fail Clean The copy is not clean: 2 files are changed or new: package.json, note.txt."),
			shown,
		);
		assert.ok(shown.includes("- skipped New version It needs Clean, which failed."), shown);
		assert.ok(shown.includes("No update can start: Clean failed. No switch. A fetch can change origin/main."), shown);
		assert.ok(world.calls.every(({ binary }) => binary === "git"));
		assert.deepEqual(readdirSync(world.tempFolder), []);
	}
});

test("a copy with a commit that origin/main does not hold cannot fast-forward: limen update ends with 1", async () => {
	const world = updateWorld(remote, { at: "older", config: GOOD_CONFIG, builderApp: true });
	const own = commitFiles(world.copy, { "own.txt": "a commit of this machine\n" }, "A commit of this machine");
	assert.equal(await dispatch(["update"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(
		shown.includes(
			"✗ fail Fast-forward The copy cannot fast-forward: it holds 1 commit that origin/main does not hold, and origin/main holds 1 commit that the copy does not hold.",
		),
		shown,
	);
	assert.ok(shown.includes("- skipped New version It needs Fast-forward, which failed."), shown);
	assert.equal(gitIn(world.copy, "rev-parse", "HEAD"), own);
	assert.deepEqual(readdirSync(world.tempFolder), []);
});

test("limen update lists unfinished runs and live engines without inferring publication", async () => {
	const world = updateWorld(remote, { at: "newer", config: GOOD_CONFIG });
	const started = Date.parse("2026-12-11T10:00:00Z");
	const live = putRun(world.places.runs, { repository: "octo/alpha", issue: 7, pid: process.pid, started });
	const ended = putRun(world.places.runs, { repository: "octo/alpha", issue: 8, started });
	const over = putRun(world.places.runs, { repository: "octo/alpha", issue: 9, started, over: started });
	const stillLive = putRun(world.places.runs, {
		repository: "octo/alpha",
		issue: 10,
		pid: process.pid,
		started,
		over: started,
	});
	assert.equal(await dispatch(["update"], world.parts), 0);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes(`${live} octo/alpha#7, started ${timeWithOffset(started)} ${ended}`), shown);
	assert.ok(
		shown.includes(
			`${ended} octo/alpha#8, started ${timeWithOffset(started)}; its process ended, and local recovery is pending`,
		),
		shown,
	);
	assert.ok(!shown.includes(over), shown);
	assert.ok(shown.includes(stillLive), shown);
});

const publicPin = ["update", "--public", "--pin", `${PUBLIC_REPOSITORY}@${remote.newer}`];

function publicWorld() {
	const world = updateWorld(remote, { at: "older", config: GOOD_CONFIG, builderApp: true, github });
	github.installations.push({ id: INSTALLATION_OF_THE_BUILDER, login: "octo" });
	return { ...world, ...publicSource(world, remote) };
}

test("a public pin fetches main without consulting the private Apps, operator Git credentials or checkout config", async () => {
	const world = publicWorld();
	gitIn(world.copy, "config", "http.extraHeader", `Authorization: ${PROJECT_SECRET}`);
	writeFileSync(join(world.home, ".netrc"), `machine github.com login user password ${PROJECT_SECRET}\n`);
	gitIn(world.copy, "update-ref", "refs/remotes/origin/main", remote.older);
	const before = stateOfTheCheckout(world.copy);
	assert.equal(await dispatch(publicPin, world.parts), 2, world.script.shown());
	assert.deepEqual(github.requests, []);
	assert.equal(world.transfers.length, 1);
	const transfer = world.transfers[0];
	assert.ok(transfer);
	assert.ok(transfer.argv.includes(PUBLIC_URL));
	assert.ok(transfer.argv.includes("http.followRedirects=false"));
	assert.equal(transfer.inheritEnvironment, false);
	assert.equal(transfer.environment?.HOME, transfer.cwd);
	assert.notEqual(transfer.environment?.HOME, world.home);
	assert.equal(transfer.environment?.GIT_CONFIG_NOSYSTEM, "1");
	assert.equal(transfer.environment?.GIT_CONFIG_GLOBAL, "/dev/null");
	assert.equal(transfer.environment?.GIT_TERMINAL_PROMPT, "0");
	assert.equal(transfer.environment?.GIT_ALLOW_PROTOCOL, "https");
	assert.equal(transfer.environment?.GIT_ASKPASS, undefined);
	assert.equal(gitIn(world.copy, "remote", "get-url", "origin"), PUBLIC_URL);
	assert.equal(gitIn(world.copy, "rev-parse", "origin/main"), remote.newer);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(readdirSync(world.tempFolder), []);
	assert.match(flat(world.script.shown()), /Fetched origin\/main anonymously/);
	assert.match(flat(world.script.shown()), /keep --public and the same --pin/);
	const evidence = [
		world.calls,
		world.transfers,
		world.output,
		world.script.shown(),
		gitIn(world.copy, "remote", "-v"),
	];
	assert.ok(!JSON.stringify(evidence).includes(PROJECT_SECRET));
});

test("public updates require a pin and one matching literal GitHub HTTPS origin before contacting anyone", async () => {
	const world = publicWorld();
	assert.equal(await dispatch(["update", "--public", "--yes"], world.parts), 2);
	assert.deepEqual(world.calls, []);
	for (const url of [
		`https://${PROJECT_SECRET}@github.com/${PUBLIC_REPOSITORY}`,
		`git@github.com:${PUBLIC_REPOSITORY}.git`,
		URL_ON_GITHUB,
	]) {
		gitIn(world.copy, "remote", "set-url", "origin", url);
		assert.equal(await dispatch(publicPin, world.parts), 1);
	}
	gitIn(world.copy, "remote", "set-url", "origin", PUBLIC_URL);
	gitIn(world.copy, "config", `url.${URL_ON_GITHUB}.insteadOf`, PUBLIC_URL);
	assert.equal(await dispatch(publicPin, world.parts), 1);
	gitIn(world.copy, "config", "--unset", `url.${URL_ON_GITHUB}.insteadOf`);
	gitIn(world.copy, "config", "--add", "remote.origin.url", URL_ON_GITHUB);
	assert.equal(await dispatch(publicPin, world.parts), 1);
	assert.ok(!world.script.shown().includes(PROJECT_SECRET));
	assert.deepEqual(world.transfers, []);
	assert.deepEqual(github.requests, []);
});

test("a failed or ambiguous public fetch cannot reuse a cached pin, stage, drain or retry with the App", async () => {
	const world = publicWorld();
	const before = stateOfTheCheckout(world.copy);
	const { machine } = world.parts;
	for (const failure of ["fetch", "ambiguous", "import"]) {
		const program: typeof machine.program = (binary) => (call) => {
			if (binary === "git" && call.cwd !== world.copy && call.argv.includes("fetch") && failure === "fetch") {
				return { status: 1, stdout: "", stderr: `failed: ${PROJECT_SECRET}` };
			}
			const answer = machine.program(binary)(call);
			const ambiguousTip = failure === "ambiguous" && call.cwd !== world.copy && call.argv.includes("rev-parse");
			const ambiguousImport = failure === "import" && call.argv[0] === "log";
			if (binary === "git" && (ambiguousTip || ambiguousImport)) {
				return { ...answer, stdout: `${answer.stdout}${remote.older}\n` };
			}
			return answer;
		};
		const parts = { ...world.parts, machine: { ...machine, program } };
		assert.equal(await dispatch([...publicPin, "--yes"], parts), 1, failure);
	}
	gitIn(world.copy, "update-ref", "refs/remotes/origin/main", remote.older);
	const stale = ["update", "--public", "--pin", `${PUBLIC_REPOSITORY}@${remote.older}`, "--yes"];
	assert.equal(await dispatch(stale, world.parts), 1);
	assert.equal(gitIn(world.copy, "rev-parse", "origin/main"), remote.older);
	const shown = flat(world.script.shown());
	assert.match(shown, /Anonymous fetch failed/);
	assert.match(shown, /Cannot verify the imported public commit/);
	assert.equal(shown.match(/does not match --pin/g)?.length, 2);
	assert.ok(!shown.includes(PROJECT_SECRET));
	assert.deepEqual(github.requests, []);
	assert.ok(world.calls.every(({ binary }) => binary === "git"));
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(readdirSync(world.tempFolder), []);
});

function fetchOfGitHubGoesTo(bare: string) {
	return (call: Parameters<NonNullable<Parameters<typeof updateWorld>[1]["gitFor"]>>[0]) => {
		if (call.argv[0] !== "fetch") {
			return call;
		}
		const count = Number(call.environment?.GIT_CONFIG_COUNT ?? 0);
		const redirect = {
			GIT_CONFIG_COUNT: String(count + 1),
			[`GIT_CONFIG_KEY_${count}`]: `url.${bare}.insteadOf`,
			[`GIT_CONFIG_VALUE_${count}`]: URL_ON_GITHUB,
		};
		return { ...call, environment: { ...call.environment, ...redirect } };
	};
}

test("with a stored builder App and a copy of a repository on github.com, the fetch carries a token of the App for that one repository, and no line shows the token", async () => {
	const world = updateWorld(remote, {
		at: "newer",
		config: GOOD_CONFIG,
		builderApp: true,
		github,
		gitFor: fetchOfGitHubGoesTo(remote.bare),
	});
	gitIn(world.copy, "remote", "set-url", "origin", URL_ON_GITHUB);
	github.installations.push({ id: INSTALLATION_OF_THE_BUILDER, login: "octo" });
	assert.equal(await dispatch(["update"], world.parts), 0);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes("Fetched origin/main as limen-builder-octo[bot], the builder App"), shown);
	assert.ok(!shown.includes("ghs_"), shown);
	assert.deepEqual(
		github.tokenRequests.map((each) => each.body),
		[{ repositories: ["limen"] }],
	);
	const fetches = world.calls.filter(({ call }) => call.argv[0] === "fetch");
	assert.equal(fetches.length, 1);
	assert.equal(fetches[0]?.call.environment?.GH_TOKEN, TOKEN_OF_THE_BUILDER);
	assert.equal(fetches[0]?.call.environment?.GIT_TERMINAL_PROMPT, "0");
	const others = world.calls.filter(({ call }) => call.argv[0] !== "fetch");
	assert.ok(others.every(({ call }) => call.environment?.GH_TOKEN === undefined));
});

test("a stored builder App that gives no token for the repository of the copy ends with 1, and no fetch starts", async () => {
	const world = updateWorld(remote, { at: "older", config: GOOD_CONFIG, builderApp: true, github });
	gitIn(world.copy, "remote", "set-url", "origin", URL_ON_GITHUB);
	assert.equal(await dispatch(["update"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(
		shown.includes(
			"✗ fail Fetch The builder App limen-builder-octo gives no token for octo/limen: The App is not installed on octo.",
		),
		shown,
	);
	assert.ok(shown.includes("- skipped Fast-forward It needs Fetch, which failed."), shown);
	assert.deepEqual(
		world.calls.filter(({ call }) => call.argv[0] === "fetch"),
		[],
	);
});

test("a folder that is no Git checkout ends with 1, and a flag that limen update does not know ends with the usage error", async () => {
	const world = updateWorld(remote, { at: "newer", config: GOOD_CONFIG });
	const notACheckout = { ...world.parts, package: { ...world.parts.package, folder: world.tempFolder } };
	assert.equal(await dispatch(["update"], notACheckout), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes("is not the top folder of a Git checkout"), shown);
	assert.ok(shown.includes("current not known newest not known"), shown);
	assert.ok(shown.includes("No update can start: Copy failed. No switch. A fetch can change origin/main."), shown);
	const wrongFlag = updateWorld(remote, { at: "newer", config: GOOD_CONFIG });
	assert.equal(await dispatch(["update", "--to", "main"], wrongFlag.parts), 2);
	assert.equal(wrongFlag.script.shown(), "limen: Unknown option '--to'\n");
	assert.deepEqual(wrongFlag.calls, []);
});
