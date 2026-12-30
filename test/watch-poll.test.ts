import assert from "node:assert/strict";
import { test } from "node:test";
import { storeApp } from "../apps/config.ts";
import { LOCKS } from "../github/claim.ts";
import { type Call, execOf } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { watchCommand } from "../host/watch.ts";
import { BUILDER } from "./app-command-world.ts";
import { memoryStore, testKey } from "./apps-fakes.ts";
import { apiPathOf, pollOf, requestOf, requestsOf } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import { ALPHA, BETA, FAKE_MODEL, watchWorld } from "./watch-world.ts";

const HOUR_MS = 3_600_000;
const LOCKS_AS_THE_REMOTE_HOLDS_THEM = `+${LOCKS}*:${LOCKS}*`;
const actionLines = (lines: readonly string[]) => lines.filter((line) => /^[^ ]+\/[^ ]+#\d+: /.test(line));

const api = await fakeGitHubOfThisFile();

type WorldOfTheWatch = ReturnType<typeof watchWorld>;

const remoteOf = (world: WorldOfTheWatch, name: string) =>
	world.repositories.find((each) => each.name === name)?.bare ?? "";

test("an idle tick costs one GraphQL poll and one git fetch of the locks for each repository, and no REST request; an unchanged issue is not read again, and a changed one is", async () => {
	const world = watchWorld([ALPHA, BETA]);
	world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL });
	for (const name of [ALPHA, BETA]) {
		for (let number = 1; number <= 20; number += 1) {
			world.githubOf(name).addIssue({ number, labels: ["run:mac", "needs-owner"] });
		}
	}
	world.githubOf(ALPHA).addIssue({ number: 21 });
	world.githubOf(BETA).addIssue({ number: 22, labels: ["run:linux"] });
	const sleepsThatEndAtOnce: number[] = [];
	world.afterEachTick.push((tick) => {
		if (tick.stop?.aborted) {
			sleepsThatEndAtOnce.push(tick.number);
		}
		if (tick.number === 2) {
			world.githubOf(ALPHA).addComment(5, "A note for the next run.");
			world.githubOf(BETA).issues.get(7)?.labels.push("bug");
		}
		if (tick.number === 4) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	const [first, second, third, fourth, ...more] = world.ticks.map((tick) => requestsOf(tick.calls));
	assert.deepEqual(more, []);
	const readsOfTheFirstTick = (first ?? []).filter((path) => /\/issues\/\d+$/.test(path));
	assert.equal(readsOfTheFirstTick.length, 40, (first ?? []).join("\n"));
	assert.ok(!(first ?? []).some((path) => /\/issues\/2[12]/.test(path)), "an issue with no run label for this machine");
	const lists = [pollOf(ALPHA), pollOf(BETA)];
	assert.deepEqual(second, lists);
	const gitOfTheSecondTick = world.ticks[1]?.gitCalls.map((call) => call.argv.filter((part) => !part.startsWith("-")));
	assert.deepEqual(gitOfTheSecondTick, [
		["core.hooksPath=/dev/null", "fetch", remoteOf(world, ALPHA), LOCKS_AS_THE_REMOTE_HOLDS_THEM],
		["core.hooksPath=/dev/null", "for-each-ref", LOCKS],
		["core.hooksPath=/dev/null", "fetch", remoteOf(world, BETA), LOCKS_AS_THE_REMOTE_HOLDS_THEM],
		["core.hooksPath=/dev/null", "for-each-ref", LOCKS],
	]);
	assert.deepEqual(third, [
		pollOf(ALPHA),
		`repos/${ALPHA}/issues/5`,
		`repos/${ALPHA}/issues/5/comments`,
		`repos/${ALPHA}/collaborators/octo/permission`,
		pollOf(BETA),
		`repos/${BETA}/issues/7`,
		`repos/${BETA}/issues/7/comments`,
	]);
	assert.deepEqual(fourth, lists);
	assert.deepEqual(actionLines(world.lines), []);
	assert.deepEqual(sleepsThatEndAtOnce, [], "with no stop and no exit of a local engine, each sleep lasts its time");
	assert.equal(world.ticks.at(-1)?.stop?.aborted, true, "a stop signal ends the sleep between ticks at once");
});

test("a new stop beyond the previous issue count reaches the very next tick, even after a quiet poll", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL });
	const github = world.githubOf(ALPHA);
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			for (let number = 1; number <= 67; number++) {
				github.addIssue({ number });
			}
			github.addIssue({ number: 68, labels: ["run:mac", "stop"] });
		}
		if (tick.number === 3) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	const ticks = world.ticks.map((tick) => requestsOf(tick.calls));
	assert.deepEqual(
		ticks.map((paths) => paths.filter((p) => p === pollOf(ALPHA)).length),
		[1, 2, 1],
	);
	assert.ok(ticks[1]?.includes(`repos/${ALPHA}/issues/68`));
	assert.ok(!world.lines.some((line) => line.includes("claimed attempt")));
});

test("a repository whose list fails and an issue whose read fails print one line each, and the tick goes on for the others", async () => {
	const world = watchWorld([ALPHA, BETA]);
	world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL });
	world.githubOf(ALPHA).addIssue({ number: 1, labels: ["run:mac"] });
	world.githubOf(ALPHA).failWhen = (argv) =>
		requestOf({ argv }) === pollOf(ALPHA) ? "HTTP 502 from the fake" : undefined;
	const beta = world.githubOf(BETA);
	beta.addIssue({ number: 4, labels: ["run:mac"] });
	const expiredAnHourAgo = lockOfAnotherMachine("beta-4-builder-1", Date.now() - HOUR_MS);
	anotherMachineLocks(remoteOf(world, BETA), 4, expiredAnHourAgo);
	beta.addIssue({ number: 5, labels: ["run:mac"] });
	beta.failWhen = (argv) => (apiPathOf(argv) === `repos/${BETA}/issues/5` ? "HTTP 500 from the fake" : undefined);
	world.afterEachTick.push(() => world.controller.abort());
	assert.equal(await world.watch(), 0);
	assert.ok(
		world.lines.includes(
			`${ALPHA}: skipped in this tick: the poll of the open issues and pull requests failed (exit 1): HTTP 502 from the fake`,
		),
		world.lines.join("\n"),
	);
	const [readFailed, ended, ...more] = actionLines(world.lines);
	assert.equal(readFailed, `${BETA}#5: the read failed: the issue read failed (exit 1): HTTP 500 from the fake`);
	assert.match(
		ended ?? "",
		/^rook\/beta#4: ended beta-4-builder-1: died, because the lock of the run, which the machine other holds, expired at /,
	);
	assert.deepEqual(more, []);
	assert.deepEqual(beta.issues.get(4)?.labels, ["run:mac"]);
	assert.equal(lockIn(remoteOf(world, BETA), 4), undefined);
});

const SECONDS_THAT_NO_TEST_WAITS = "30";
const SHORT_LIMIT_MS = 200;

test("a poll of a repository that times out skips only that repository for the tick: the real runner ends the stalled program, the line names the call, the other repository still runs, and the watch makes its next tick", async () => {
	const world = watchWorld([ALPHA, BETA]);
	world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL });
	world.githubOf(ALPHA).addIssue({ number: 1, labels: ["run:mac", "needs-owner"] });
	const beta = world.githubOf(BETA);
	beta.addIssue({ number: 4, labels: ["run:mac", "needs-owner"] });
	const expiredAnHourAgo = lockOfAnotherMachine("beta-4-builder-1", Date.now() - HOUR_MS);
	anotherMachineLocks(remoteOf(world, BETA), 4, expiredAnHourAgo);
	const stalled = execOf("sleep");
	const stalledPolls: number[] = [];
	const gh = (call: Call) => {
		if (requestOf(call) !== pollOf(ALPHA) || world.ticks.length > 0) {
			return world.parts.gh(call);
		}
		stalledPolls.push(world.ticks.length + 1);
		return stalled({ argv: [SECONDS_THAT_NO_TEST_WAITS], timeoutMs: SHORT_LIMIT_MS });
	};
	world.afterEachTick.push((tick) => {
		if (tick.number === 2) {
			world.controller.abort();
		}
	});
	assert.equal(await watchCommand([], { ...world.parts, gh }, world.controller.signal), 0);
	assert.deepEqual(stalledPolls, [1]);
	assert.deepEqual(
		world.lines.filter((line) => line.includes("skipped in this tick")),
		[`${ALPHA}: skipped in this tick: sleep 30 timed out: it did not end within 0.2 s, so Limen ended it.`],
	);
	const [first, second] = world.ticks.map((tick) => requestsOf(tick.calls));
	assert.ok(first?.includes(pollOf(BETA)), "the tick went on to the other repository");
	assert.ok(first?.includes(`repos/${BETA}/issues/4`), (first ?? []).join("\n"));
	const [ended, ...more] = actionLines(world.lines);
	assert.match(
		ended ?? "",
		/^rook\/beta#4: ended beta-4-builder-1: died, because the lock of the run, which the machine other holds, expired at /,
	);
	assert.deepEqual(more, []);
	assert.equal(lockIn(remoteOf(world, BETA), 4), undefined);
	assert.ok(second?.includes(pollOf(ALPHA)), "the next tick reads the repository again");
	assert.ok(second?.includes(`repos/${ALPHA}/issues/1`), (second ?? []).join("\n"));
});

test("the watch asks once for each invalid or conflicting issue role and never starts a run under it", async () => {
	const world = watchWorld([BETA]);
	world.writeConfig({ repositories: [BETA], engine: FAKE_MODEL });
	const beta = world.githubOf(BETA);
	const cases = [
		{ number: 6, roles: ["role:reviewer"] },
		{ number: 7, roles: ["role:researcher"] },
		{ number: 8, roles: ["role:builder", "Role:researcher"] },
	];
	for (const { number, roles } of cases) {
		beta.addIssue({ number, labels: ["run:mac", ...roles] });
	}
	beta.addIssue({ number: 9, labels: ["run:mac", "run:linux"] });
	beta.addIssue({ number: 10, labels: ["run:mac", "role:reviewer", "Stop"] });
	beta.addIssue({ number: 11, labels: ["run:mac", "role:reviewer", "Needs-Owner"] });
	world.afterEachTick.push((tick) => {
		if (tick.number === 3) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.equal(beta.comments.length, cases.length, world.lines.join("\n"));
	for (const { number, roles } of cases) {
		assert.deepEqual(beta.issues.get(number)?.labels, ["run:mac", ...roles, "needs-owner"]);
		const body = beta.comments.find((comment) => comment.issue === number)?.body ?? "";
		for (const role of roles) {
			assert.ok(body.includes(role), body);
		}
		assert.match(body, /Valid issue roles: builder, maintainer\./);
		assert.match(body, /<!-- limen-owner-needed -->/);
		assert.match(body, /@octo/);
		assert.equal(lockIn(remoteOf(world, BETA), number), undefined);
	}
	assert.match(beta.comments.find((comment) => comment.issue === 8)?.body ?? "", /more than one/i);
	assert.deepEqual(
		world.ticks.slice(1).map((tick) => requestsOf(tick.calls)),
		[[pollOf(BETA)], [pollOf(BETA)]],
	);
	assert.ok(!world.ticks.some((tick) => tick.gitCalls.some((call) => call.argv.includes("push"))));
});

test("the lock of a run of another machine is read in each tick, with no read of its issue, and it is no activity of this machine, so the sleep steps up: while that machine renews the lock nothing is decided, and in the first tick after the lock expired the watch ends the run died from the view in memory and the lock of that tick, with no read of the issue", async () => {
	const world = watchWorld([BETA]);
	const limits = { leaseMs: 40_000 };
	world.writeConfig({ repositories: [BETA], limits, engine: FAKE_MODEL });
	const beta = world.githubOf(BETA);
	beta.addIssue({ number: 4, labels: ["run:mac"] });
	const TICKS_WITH_A_RENEW = 3;
	const TICK_AFTER_THE_LOCK_EXPIRED = 5;
	const renew = () =>
		anotherMachineLocks(
			remoteOf(world, BETA),
			4,
			lockOfAnotherMachine("beta-4-builder-1", world.parts.now() + limits.leaseMs),
		);
	renew();
	const endedInTick: number[] = [];
	world.afterEachTick.push((tick) => {
		if (tick.number <= TICKS_WITH_A_RENEW) {
			renew();
		}
		if (endedInTick.length === 0 && actionLines(world.lines).length > 0) {
			endedInTick.push(tick.number);
		}
		if (tick.number === TICK_AFTER_THE_LOCK_EXPIRED) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	const [ended, ...more] = actionLines(world.lines);
	assert.match(ended ?? "", /^rook\/beta#4: ended beta-4-builder-1: died, because the lock of the run, which/);
	assert.deepEqual(more, []);
	assert.deepEqual(endedInTick, [TICK_AFTER_THE_LOCK_EXPIRED]);
	assert.deepEqual(
		world.ticks.map((tick) => tick.sleepMs),
		[15_000, 30_000, 60_000, 60_000, 15_000],
		"the first tick reads the issue, the next 3 are idle, and the tick that ends the run is not",
	);
	const readsOf4 = world.ticks.map(
		(tick) => requestsOf(tick.calls).filter((path) => path.endsWith("/issues/4")).length,
	);
	assert.deepEqual(readsOf4, [1, 0, 0, 0, 0]);
	const gitReadsOfTheLocks = world.ticks.map(
		(tick) => tick.gitCalls.filter((call) => call.argv.includes("for-each-ref")).length,
	);
	assert.deepEqual(gitReadsOfTheLocks.slice(0, 4), [1, 1, 1, 1], "each tick reads the locks");
});

test("each owner has its own writer, renewed before its token ends: a repository whose owner has no installation of the App is skipped in each tick, with one line when that starts, and the other goes on as the App", async () => {
	const store = memoryStore();
	const world = watchWorld([ALPHA, BETA], { store, api: api.url });
	const fiftyMinutes = 50 * 60_000;
	world.writeConfig({ repositories: [ALPHA, BETA], limits: { tickMs: fiftyMinutes }, engine: FAKE_MODEL });
	const key = testKey();
	storeApp(limenPlacesOf(world.parts).appsFile, {
		role: "builder",
		id: BUILDER.id,
		slug: BUILDER.slug,
		name: BUILDER.slug,
	});
	store.put(BUILDER.slug, key.privateKeyPem);
	api.installations.splice(0, api.installations.length, { id: 31, login: "octo" });
	api.users.set(BUILDER.login, BUILDER.user);
	api.jwtChecks = [{ appId: BUILDER.id, publicKeyPem: key.publicKeyPem }];
	const tokens: string[] = [];
	api.issueToken = () => {
		const token = `ghs_FAKE-${tokens.length + 1}`;
		tokens.push(token);
		world.githubOf(ALPHA).users.set(token, { login: BUILDER.login, type: "Bot" });
		return { token, expiresAt: new Date(world.parts.now() + HOUR_MS).toISOString() };
	};
	world.afterEachTick.push((tick) => {
		if (tick.number === 2) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const skipped = `${BETA}: skipped in each tick until its writer works: The builder App ${BUILDER.slug} gives no token for ${BETA}: The App is not installed on rook. Install it there first.`;
	assert.deepEqual(
		world.lines.filter((line) => line.startsWith(`${BETA}:`)),
		[skipped],
	);
	assert.ok(
		world.lines.includes(
			`${ALPHA}: Writes to GitHub as ${BUILDER.login}, the builder App. No reviewer run starts: no reviewer App is stored. A pull request that must get a review waits for the approval of a person.`,
		),
		world.lines.join("\n"),
	);
	const lists = world.calls.filter((call) => requestOf(call)?.startsWith(pollOf("")));
	assert.deepEqual(
		lists.map((call) => [requestOf(call), call.environment?.GH_TOKEN]),
		[
			[pollOf(ALPHA), tokens[0]],
			[pollOf(ALPHA), tokens[1]],
		],
		"the token ends 10 minutes after the second tick starts, so the watch renews it before that tick",
	);
});
