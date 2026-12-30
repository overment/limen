import assert from "node:assert/strict";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readStoredApps, storeApp } from "../apps/config.ts";
import { pollSize } from "../github/poll-size.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { drainFileIn } from "../host/machine.ts";
import { BUILDER } from "./app-command-world.ts";
import { OWNER, pollOf, requestsOf, secondsOnly } from "./fake-gh.ts";
import { reviewOn } from "./fake-gh-pulls.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { anOperatorDeletesTheLock, anotherMachineLocks, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import {
	aBuilderRunEnded,
	HEAD,
	IDLE_TICK_WITH_A_WAITING_PULL_REQUEST,
	mergeWorld,
	OLDER,
	REVIEWER_BOT,
} from "./merge-world.ts";
import { ALPHA } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const REVIEW = '{ "review": "always", "merge": "approved" }';
const GREEN = { status: "completed", conclusion: "success" };
const PULL = `repos/${ALPHA}/pulls/1`;
const REVIEWS = `${PULL}/reviews?per_page=100`;
const FILES = `${PULL}/files?per_page=100`;
const REF = `repos/${ALPHA}/git/ref/heads/run/7`;
const CHECKS = `repos/${ALPHA}/commits/${HEAD}/check-runs?per_page=100`;
const STATUS = `repos/${ALPHA}/commits/${HEAD}/status?per_page=100`;
const TICKS_OF_A_STALE_HEAD = 6;

const ticksThatRead = (world: ReturnType<typeof mergeWorld>["world"]) => (path: string) =>
	world.ticks.filter((tick) => requestsOf(tick.calls).includes(path)).map((tick) => tick.number);

const DURING_REVIEW = {
	"replacement PR on the same commit": { number: 2 },
	"different head and matching tip": { polledHead: OLDER, polledTip: OLDER },
	"missing tip": { polledTip: "" },
	"different tip": { polledTip: OLDER },
	"missing PR": { state: "closed" },
	"failed poll": {},
	"failed tick before the poll": {},
	"different repository ID": {},
	"missing repository ID": {},
	"repository with no ID from the start": {},
	"failed check": {},
};

for (const [change, fields] of Object.entries(DURING_REVIEW)) {
	test(`during a reviewer lock: a ${change} cannot reuse the earlier clear gate`, async () => {
		const { world, github, pull, approveOn, remoteOfTheLocks, stopAfter } = mergeWorld(api, { mostRunsForOneIssue: 1 });
		github.repositoryFiles.set(".github/workflows/ci.yml", "on: pull_request\n");
		github.checks.set(HEAD, [GREEN]);
		pull.mergeableState = "clean";
		if (change === "repository with no ID from the start") {
			github.databaseId = null;
		}
		const originalId = github.databaseId;
		const savedRuns = `${world.runsRoot}.saved`;
		world.afterEachTick.push(({ number, calls }) => {
			if (number === 5) {
				const lock = lockOfAnotherMachine("alpha-7-reviewer-2", github.now() + 600_000);
				anotherMachineLocks(remoteOfTheLocks, 7, { ...lock, role: "reviewer" });
				approveOn(HEAD);
			}
			if (number === 6) {
				Object.assign(pull, fields);
				switch (change) {
					case "failed poll":
						github.failWhen = (argv) => (argv.includes("graphql") ? "HTTP 502" : undefined);
						break;
					case "failed tick before the poll":
						renameSync(world.runsRoot, savedRuns);
						writeFileSync(world.runsRoot, "not a folder");
						break;
					case "different repository ID":
						github.databaseId = 67890;
						break;
					case "missing repository ID":
						github.databaseId = null;
						break;
					case "failed check":
						github.checks.set(HEAD, [{ status: "completed", conclusion: "failure" }]);
				}
			}
			if (number === 7) {
				if (change === "failed tick before the poll") {
					rmSync(world.runsRoot);
					renameSync(savedRuns, world.runsRoot);
					assert.deepEqual(calls, []);
					assert.match(world.lines.join("\n"), /The tick failed: .*ENOTDIR/);
				}
				github.databaseId = originalId;
				pull.number = 1;
				pull.state = "open";
				delete pull.polledHead;
				delete pull.polledTip;
				github.failWhen = () => undefined;
			}
			if (number === 8) {
				anOperatorDeletesTheLock(remoteOfTheLocks, 7);
			}
		});
		stopAfter(14);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const readsOf = ticksThatRead(world);
		const final = change === "failed check" || !originalId ? [] : [14];
		assert.deepEqual(readsOf(REVIEWS), [1, 9, ...final]);
		assert.deepEqual(readsOf(`${PULL}/merge`), final);
		assert.deepEqual(readsOf(FILES), [5, change === "failed check" ? 9 : 13]);
		assert.deepEqual(readsOf(CHECKS), [5, change === "failed check" ? 10 : 13, ...final]);
	});
}

const REVIEW_OBSERVATIONS = {
	"failed lookup after disappearance": { continuous: false, first: undefined },
	"conflicting pages": { continuous: false, first: { polledHead: OLDER, polledTip: OLDER } },
	"matching pages": { continuous: true, first: {} },
	"two matching PRs on the same head": { continuous: false, first: { number: 1 } },
	"conflicting tip to another base": { continuous: false, first: { number: 1, base: "release", polledTip: OLDER } },
	"matching tip to another base": { continuous: true, first: { number: 1, base: "release", polledTip: HEAD } },
};

const boundary = pollSize({ issues: 1, pulls: 1 }, { issues: 0, pulls: 0 }, true, true).pulls;

for (const [observation, { continuous, first }] of Object.entries(REVIEW_OBSERVATIONS)) {
	test(`review timing follows the poll: ${observation}`, async () => {
		const { world, github, pull, remoteOfTheLocks, stopAfter } = mergeWorld(api);
		github.repositoryFiles.set(".github/workflows/ci.yml", "on: pull_request\n");
		pull.number = 99;
		pull.mergeableState = "clean";
		const pr = `repos/${ALPHA}/pulls/99`;
		const disappeared = first === undefined;
		world.afterEachTick.push(({ number, calls }) => {
			if (number === 5 && disappeared) {
				pull.state = "closed";
				github.failWhen = (argv) => (argv.includes(pr) ? "HTTP 502" : undefined);
			}
			if (number === 6) {
				const lock = lockOfAnotherMachine("alpha-7-reviewer-2", github.now() + 600_000);
				anotherMachineLocks(remoteOfTheLocks, 7, { ...lock, role: "reviewer" });
				pull.state = "open";
				github.failWhen = () => undefined;
				reviewOn(github, pull.number, { user: REVIEWER_BOT, state: "APPROVED", commit_id: HEAD });
				if (disappeared) {
					assert.match(world.lines.join("\n"), /HTTP 502/);
					return;
				}
				github.pullRequests.unshift({ ...pull, ...first });
				for (let i = 1; i < boundary; i++) {
					github.pullRequests.push({ ...pull, number: 10 + i, head: `other/${i}` });
				}
			}
			if (number === 7 && !disappeared) {
				assert.deepEqual(requestsOf(calls), [pollOf(ALPHA), pollOf(ALPHA)]);
				assert.ok(calls[1]?.argv.includes(`pullRequestsAfter=${boundary}`));
				github.pullRequests.splice(0, github.pullRequests.length, pull);
			}
			if (number === 8) {
				anOperatorDeletesTheLock(remoteOfTheLocks, 7);
			}
		});
		stopAfter(14);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const readsOf = ticksThatRead(world);
		const final = continuous ? 11 : 14;
		assert.deepEqual(readsOf(`${pr}/reviews?per_page=100`), [1, 9, final]);
		const files = readsOf(`${pr}/files?per_page=100`);
		const checks = readsOf(CHECKS);
		const merge = readsOf(`${pr}/merge`);
		assert.deepEqual(
			{ files, checks, merge },
			{
				files: [5, continuous ? 9 : 13],
				checks: [5, continuous ? 10 : 13, final],
				merge: [final],
			},
		);
	});
}

const main = { number: 99, base: "main" };
const release = { number: 99, base: "release" };
const alternative = { number: 100, base: "main" };
const conflict = /conflicting identities for pull request #99/;
const BEFORE_REVIEW = {
	"a failed second poll page": { rows: undefined, remaining: main, reason: /skipped in this tick: .*HTTP 502/ },
	"two matching PRs on separate pages": {
		rows: [main, alternative],
		remaining: main,
		reason: /#99 and #100 both match run\/7/,
	},
	"main then release with another PR": { rows: [main, release, alternative], remaining: alternative, reason: conflict },
	"main then release alone": { rows: [main, release], remaining: main, reason: conflict },
};

for (const [problem, { rows, remaining, reason }] of Object.entries(BEFORE_REVIEW)) {
	test(`${problem}: grace starts at the next unambiguous poll before review`, async () => {
		const { world, github, pull, pushTo, remoteOfTheLocks, stopAfter } = mergeWorld(api);
		github.repositoryFiles.set(".github/workflows/ci.yml", "on: pull_request\n");
		pull.number = main.number;
		pull.mergeableState = "clean";
		world.afterEachTick.push(({ number }) => {
			if (number === 5) {
				const listed = (rows ?? [main, alternative]).map((row) => ({ ...pull, ...row }));
				github.pullRequests.splice(0, 1, ...listed);
				for (let i = 1; i < boundary; i++) {
					github.pullRequests.push({ ...pull, number: 10 + i, head: `other/${i}` });
				}
				if (!rows) {
					pushTo(OLDER);
					github.failWhen = (argv) =>
						argv.some((field) => field.startsWith("pullRequestsAfter=")) ? "HTTP 502" : undefined;
				}
			}
			if (number === 6) {
				pull.number = remaining.number;
				github.pullRequests.splice(0, github.pullRequests.length, pull);
				pushTo(HEAD);
			}
			if (number === 7) {
				const lock = lockOfAnotherMachine("alpha-7-reviewer-2", github.now() + 600_000);
				anotherMachineLocks(remoteOfTheLocks, 7, { ...lock, role: "reviewer" });
				reviewOn(github, pull.number, { user: REVIEWER_BOT, state: "APPROVED", commit_id: HEAD });
				Object.assign(github.issues.get(7) ?? {}, { updated_at: secondsOnly(github.now()) });
			}
			if (number === 8) {
				anOperatorDeletesTheLock(remoteOfTheLocks, 7);
			}
		});
		stopAfter(12);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const readsOf = ticksThatRead(world);
		const pr = `repos/${ALPHA}/pulls/${remaining.number}`;
		const merge = readsOf(`${pr}/merge`);
		const unique = world.ticks.find((tick) => tick.number === 7);
		const checked = world.ticks.find((tick) => tick.number === 11);
		assert.ok(unique && checked);
		assert.equal(checked.clockMs - unique.clockMs, 60_000);
		assert.deepEqual(requestsOf(world.ticks[5]?.calls ?? []), [pollOf(ALPHA), pollOf(ALPHA)]);
		assert.ok(world.ticks[5]?.calls[1]?.argv.includes(`pullRequestsAfter=${boundary}`));
		const sameNumber = remaining.number === main.number;
		assert.deepEqual(readsOf(`${pr}/files?per_page=100`), sameNumber ? [5, 11] : [11]);
		assert.deepEqual(readsOf(CHECKS), [5, 11, 12]);
		assert.deepEqual(merge, [12]);
		assert.deepEqual(readsOf(`${pr}/reviews?per_page=100`), sameNumber ? [1, 7, 9, 12] : [7, 9, 12]);
		assert.match(world.lines.join("\n"), reason);
	});
}

test("a failed rule refresh cannot hide a head change before a reviewer lock", async () => {
	const { world, github, pull, approveOn, pushTo, remoteOfTheLocks, stopAfter } = mergeWorld(api);
	github.repositoryFiles.set(".github/workflows/ci.yml", "on: pull_request\n");
	pull.mergeableState = "clean";
	const rule = `repos/${ALPHA}/contents/.github/limen.json`;
	world.afterEachTick.push(({ number, calls }) => {
		if (number === 16) {
			pushTo(OLDER);
			github.failWhen = (argv) => (argv.includes(rule) ? "HTTP 502" : undefined);
		}
		if (number === 17) {
			assert.deepEqual(requestsOf(calls), [pollOf(ALPHA), rule]);
			assert.match(world.lines.join("\n"), /pull requests are not read in this tick: .*HTTP 502/);
			github.failWhen = () => undefined;
			pushTo(HEAD);
			const lock = lockOfAnotherMachine("alpha-7-reviewer-2", github.now() + 600_000);
			anotherMachineLocks(remoteOfTheLocks, 7, { ...lock, role: "reviewer" });
			approveOn(HEAD);
		}
		if (number === 18) {
			assert.deepEqual(requestsOf(calls), [pollOf(ALPHA)]);
			anOperatorDeletesTheLock(remoteOfTheLocks, 7);
		}
	});
	stopAfter(24);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const readsOf = ticksThatRead(world);
	assert.deepEqual(readsOf(rule), [1, 17, 19, 24]);
	assert.deepEqual(readsOf(REVIEWS), [1, 19, 24]);
	assert.deepEqual(
		{ files: readsOf(FILES), checks: readsOf(CHECKS), merge: readsOf(`${PULL}/merge`) },
		{ files: [5, 23], checks: [5, 23, 24], merge: [24] },
	);
});

for (const step of ["fix", "approval", "ready-fast", "review"]) {
	test(`the poll and REST agree on an old head: no ${step}, one warning and only the poll on later ticks`, async () => {
		const outcomeOfTheBuilderRun = step === "ready-fast" ? step : "ready";
		const { world, github, pull, approveOn, actionLines, stopAfter } = mergeWorld(api, {
			rule: REVIEW,
			outcomeOfTheBuilderRun,
		});
		pull.reportedHead = OLDER;
		pull.mergeableState = step === "fix" ? "dirty" : "clean";
		github.checks.set(OLDER, [GREEN]);
		if (step === "approval") {
			approveOn(OLDER);
		}
		stopAfter(TICKS_OF_A_STALE_HEAD);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.deepEqual(actionLines(), [
			`${ALPHA}#7: pull request #1 reports ${OLDER}, but run/7 points to ${HEAD}; waiting for the heads to match`,
		]);
		assert.equal(github.comments.length, 1, "only the original run mark");
		assert.equal(
			github.calls.some((call) => call.argv.includes("PUT")),
			false,
		);
		assert.equal(requestsOf(github.calls).includes(PULL), false);
		for (const tick of world.ticks.slice(1)) {
			assert.deepEqual(requestsOf(tick.calls), IDLE_TICK_WITH_A_WAITING_PULL_REQUEST);
		}
	});
}

test("the pull request catches up without an issue edit: read the new checks and require a new approval", async () => {
	const { world, github, pull, approveOn, stopAfter } = mergeWorld(api, { rule: REVIEW, reviewer: false });
	pull.reportedHead = OLDER;
	pull.mergeableState = "clean";
	approveOn(OLDER, OWNER);
	github.checks.set(HEAD, [{ status: "in_progress", conclusion: null }]);
	world.afterEachTick.push(({ number }) => {
		if (number === 3) {
			delete pull.reportedHead;
		}
		if (number === 5) {
			github.checks.set(HEAD, [GREEN]);
		}
		if (number === 7) {
			approveOn(HEAD, OWNER);
		}
	});
	stopAfter(9);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const readsOf = ticksThatRead(world);
	assert.deepEqual(readsOf(REVIEWS), [1, 4, 8, 9]);
	assert.deepEqual(readsOf(CHECKS), [5, 6, 9]);
	assert.deepEqual(readsOf(STATUS), [5, 6, 9]);
	assert.deepEqual(readsOf(`${PULL}/merge`), [9]);
	assert.equal(pull.mergedHead, HEAD);
});

for (const workflows of [false, true]) {
	test(`REST trails the poll with workflows=${workflows}: ready-fast must see the new rule file`, async () => {
		const { world, github, pull, actionLines, stopAfter } = mergeWorld(api, {
			rule: REVIEW,
			reviewer: false,
			outcomeOfTheBuilderRun: "ready-fast",
		});
		if (workflows) {
			github.repositoryFiles.set(".github/workflows/ci.yml", "on: pull_request\n");
		}
		pull.reportedHead = OLDER;
		pull.mergeableState = "clean";
		pull.files = ["hello.ts"];
		github.checks.set(HEAD, [GREEN]);
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				pull.polledHead = HEAD;
			}
			if (number === 4) {
				delete pull.reportedHead;
				pull.files.push(".github/limen.json");
			}
		});
		stopAfter(8);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.equal(pull.mergedHead, undefined, actionLines().join("\n"));
		assert.match(actionLines().at(-1) ?? "", /ready-fast .* has no effect: .* changes the rule file/);
		const readsOf = ticksThatRead(world);
		assert.deepEqual(readsOf(`${PULL}/merge`), []);
		assert.deepEqual(readsOf(FILES), workflows ? [6] : [5]);
		assert.deepEqual(readsOf(CHECKS), [6]);
		if (!workflows) {
			assert.deepEqual(readsOf(REVIEWS), [1, 2, 5]);
			assert.equal(actionLines().filter((line) => line.includes("REST")).length, 1);
		}
		assert.equal(github.comments.length, 1);
	});
}

test("a REST disagreement invalidates passed checks and an approval even when the poll stays on the same head", async () => {
	const { world, github, pull, approveOn, stopAfter } = mergeWorld(api, { rule: REVIEW, reviewer: false });
	pull.polledHead = HEAD;
	github.checks.set(HEAD, [GREEN]);
	world.afterEachTick.push(({ number }) => {
		if (number === 2) {
			approveOn(HEAD, OWNER);
			pull.reportedHead = OLDER;
			pull.mergeableState = "dirty";
		}
		if (number === 5) {
			delete pull.reportedHead;
			pull.mergeableState = "clean";
			Object.assign(pull.reviews[0] ?? {}, { state: "DISMISSED" });
			github.checks.set(HEAD, [{ status: "in_progress", conclusion: null }]);
		}
		if (number === 7) {
			github.checks.set(HEAD, [GREEN]);
		}
		if (number === 8) {
			approveOn(HEAD, OWNER);
		}
	});
	stopAfter(10);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const readsOf = ticksThatRead(world);
	assert.deepEqual(readsOf(REVIEWS), [1, 3, 6, 9, 10]);
	assert.deepEqual(readsOf(FILES), [1, 6]);
	assert.deepEqual(readsOf(CHECKS), [2, 7, 8, 10]);
	assert.deepEqual(readsOf(`${PULL}/merge`), [10]);
	assert.equal(pull.mergedHead, HEAD);
	assert.equal(github.comments.length, 1);
});

for (const reason of ["moved", "denied"]) {
	test(`the final branch read says ${reason}: stale polls cannot trigger a fix, and recovery needs fresh facts`, async () => {
		const { world, github, pull, pushTo, approveOn, actionLines, stopAfter } = mergeWorld(api);
		approveOn(HEAD);
		pull.reportedHead = HEAD;
		pull.polledTip = HEAD;
		if (reason === "moved") {
			pushTo(OLDER);
		} else {
			github.failWhen = (argv) =>
				argv.includes(REF) ? "Resource not accessible by integration (HTTP 403)" : undefined;
		}
		world.afterEachTick.push(({ number }) => {
			if (number === 3) {
				pull.mergeableState = "dirty";
			}
			if (number === 5) {
				github.failWhen = () => undefined;
				pushTo(HEAD);
				pull.mergeableState = "clean";
				github.checks.set(HEAD, [{ status: "in_progress", conclusion: null }]);
			}
			if (number === 7) {
				github.checks.set(HEAD, [GREEN]);
			}
		});
		stopAfter(9);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.equal(actionLines().length, 2, actionLines().join("\n"));
		assert.match(actionLines()[0] ?? "", reason === "moved" ? /run\/7 points to 0000000/ : /run\/7.*HTTP 403/);
		for (const tick of world.ticks.slice(3, 5)) {
			assert.deepEqual(requestsOf(tick.calls), [...IDLE_TICK_WITH_A_WAITING_PULL_REQUEST, REF]);
		}
		const readsOf = ticksThatRead(world);
		assert.deepEqual(readsOf(REVIEWS), [1, 6, 9]);
		assert.deepEqual(readsOf(FILES), [1, 6]);
		assert.deepEqual(readsOf(CHECKS), [2, 3, 7, 8, 9]);
		assert.deepEqual(readsOf(`${PULL}/merge`), [9]);
		assert.equal(pull.mergedHead, HEAD);
		assert.equal(github.comments.length, 1);
	});
}

test("a replacement writer without the reviewer App cannot merge on its cached approval", async () => {
	const { world, pull, approveOn, stopAfter } = mergeWorld(api, { rule: REVIEW, otherRepositories: ["octo/beta"] });
	approveOn(HEAD);
	world.afterEachTick.push(({ number }) => {
		if (number === 1) {
			const { appsFile } = limenPlacesOf(world.parts);
			const { builder } = readStoredApps(appsFile);
			writeFileSync(appsFile, JSON.stringify({ builder }));
			world.writeConfig({ repositories: [ALPHA] });
		}
		if (number === 3) {
			assert.equal(pull.mergedHead, undefined, world.lines.join("\n"));
			approveOn(HEAD, OWNER);
		}
	});
	stopAfter(5);
	assert.equal(await world.watch(), 0);
	const readsOf = ticksThatRead(world);
	assert.deepEqual(readsOf(REVIEWS), [1, 2, 4, 5]);
	assert.deepEqual(readsOf(`${PULL}/merge`), [5]);
	assert.equal(pull.mergedHead, HEAD);
});

test("re-adding a repository after losing the reviewer App cannot merge on the old bot's approval", async () => {
	const beta = "octo/beta";
	const { world, pull, approveOn, stopAfter } = mergeWorld(api, { rule: REVIEW, otherRepositories: [beta] });
	approveOn(HEAD);
	world.afterEachTick.push(({ number }) => {
		if (number === 1) {
			world.writeConfig({ repositories: [beta] });
		}
		if (number === 2) {
			const { appsFile } = limenPlacesOf(world.parts);
			const { builder } = readStoredApps(appsFile);
			writeFileSync(appsFile, JSON.stringify({ builder }));
			world.writeConfig({ repositories: [beta, ALPHA] });
		}
		if (number === 4) {
			assert.equal(pull.mergedHead, undefined, world.lines.join("\n"));
			approveOn(HEAD, OWNER);
		}
	});
	stopAfter(6);
	assert.equal(await world.watch(), 0);
	const readsOf = ticksThatRead(world);
	assert.deepEqual(readsOf(REVIEWS), [1, 3, 5, 6]);
	assert.deepEqual(readsOf(`${PULL}/merge`), [6]);
	assert.equal(pull.mergedHead, HEAD);
});

test("a replacement writer with a different builder login reads the issue marks again", async () => {
	const { world, stopAfter } = mergeWorld(api, { otherRepositories: ["octo/beta"] });
	world.afterEachTick.push(({ number }) => {
		if (number === 1) {
			writeFileSync(drainFileIn(world.runsRoot), "");
			const slug = "renamed-builder";
			api.users.set(`${slug}[bot]`, BUILDER.user);
			storeApp(limenPlacesOf(world.parts).appsFile, { role: "builder", id: BUILDER.id, slug, name: BUILDER.slug });
			world.writeConfig({ repositories: [ALPHA] });
		}
	});
	stopAfter(3);
	assert.equal(await world.watch(), 0);
	assert.deepEqual(ticksThatRead(world)(`repos/${ALPHA}/issues/7/comments`), [1, 2], world.lines.join("\n"));
});

test("removing a sibling repository cannot clear a failed branch confirmation and reuse passed checks", async () => {
	const { world, github, pull, approveOn, stopAfter } = mergeWorld(api, { otherRepositories: ["octo/beta"] });
	approveOn(HEAD);
	github.checks.set(HEAD, [GREEN]);
	github.failWhen = (argv) => (argv.includes(REF) ? "Resource not accessible by integration (HTTP 403)" : undefined);
	world.afterEachTick.push(({ number }) => {
		if (number === 3) {
			github.failWhen = () => undefined;
			github.checks.set(HEAD, [{ status: "in_progress", conclusion: null }]);
			world.writeConfig({ repositories: [ALPHA] });
		}
	});
	stopAfter(5);
	assert.equal(await world.watch(), 0);
	assert.equal(pull.mergedHead, undefined, world.lines.join("\n"));
	const readsOf = ticksThatRead(world);
	assert.deepEqual(readsOf(REF), [3, 4]);
	assert.deepEqual(readsOf(CHECKS), [2, 3, 5]);
	assert.deepEqual(readsOf(`${PULL}/merge`), []);
});

test("a failed writer replacement after removal preserves the minute before a refused merge can retry", async () => {
	const { world, github, pull, approveOn, stopAfter } = mergeWorld(api, { otherRepositories: ["octo/beta"] });
	approveOn(HEAD);
	github.failWhen = (argv) => (argv.includes("PUT") ? "Merge refused (HTTP 405)" : undefined);
	const issueToken = api.issueToken;
	assert.ok(issueToken);
	world.afterEachTick.push(({ number }) => {
		if (number === 3) {
			github.failWhen = () => undefined;
			world.writeConfig({ repositories: [ALPHA] });
			api.issueToken = () => undefined;
		}
		if (number === 4) {
			api.issueToken = issueToken;
		}
	});
	stopAfter(7);
	assert.equal(await world.watch(), 0);
	const tries = world.ticks.filter(({ calls }) => requestsOf(calls).includes(`${PULL}/merge`));
	assert.deepEqual(
		tries.map(({ clockMs }) => clockMs),
		[30_000, 105_000],
		world.lines.join("\n"),
	);
	assert.equal(pull.mergedHead, HEAD);
});

for (const step of ["fix", "review"]) {
	for (const reason of ["moved", "denied"]) {
		test(`branch check after the poll: ${reason}, no ${step} claim, then fresh checks on recovery`, async () => {
			const { world, github, pull, pushTo, actionLines, stopAfter } = mergeWorld(api, { rule: REVIEW });
			const polled = reason === "moved" ? OLDER : HEAD;
			const labels = `repos/${ALPHA}/labels`;
			const refuseClaim = (argv: readonly string[]) => (argv.includes(labels) ? "unexpected claim" : undefined);
			pushTo(polled);
			pull.reportedHead = polled;
			pull.polledTip = polled;
			pull.computesTo = step === "fix" ? "dirty" : "clean";
			github.checks.set(HEAD, [{ status: "completed", conclusion: "failure" }]);
			github.checks.set(polled, [GREEN]);
			world.afterEachTick.push(({ number }) => {
				if (number === 1) {
					github.failWhen = (argv) => {
						if (argv.includes(PULL) && reason === "moved") {
							pushTo(HEAD);
						}
						if (argv.includes(REF) && reason === "denied") {
							return "Resource not accessible by integration (HTTP 403)";
						}
						return refuseClaim(argv);
					};
				}
				if (number === 5) {
					github.failWhen = refuseClaim;
					delete pull.reportedHead;
					delete pull.polledTip;
					pull.mergeableState = "clean";
					github.checks.set(HEAD, [{ status: "in_progress", conclusion: null }]);
				}
			});
			stopAfter(7);
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const readsOf = ticksThatRead(world);
			assert.deepEqual(readsOf(labels), [1], actionLines().join("\n"));
			assert.equal(requestsOf(world.ticks[1]?.calls ?? []).at(-1), REF);
			assert.deepEqual(readsOf(REF), [2, 3, 4, 5, 6]);
			assert.deepEqual(readsOf(PULL), [1, 2, 6, 7]);
			assert.deepEqual(readsOf(REVIEWS), [1, 6]);
			assert.deepEqual(readsOf(FILES), [1, 6]);
			assert.deepEqual(readsOf(CHECKS), step === "review" && polled === HEAD ? [2, 7] : [7]);
			assert.equal(actionLines().length, 1, actionLines().join("\n"));
			assert.match(actionLines()[0] ?? "", reason === "moved" ? /run\/7 points to 1111111/ : /run\/7.*HTTP 403/);
			assert.equal(github.comments.length, 1);
		});
	}
}

test("at the run limit a conflict waits for branch access before asking the owner once", async () => {
	const { world, github, pull, actionLines, stopAfter } = mergeWorld(api, { mostRunsForOneIssue: 1 });
	pull.computesTo = "dirty";
	github.failWhen = (argv) => (argv.includes(REF) ? "Resource not accessible by integration (HTTP 403)" : undefined);
	world.afterEachTick.push(({ number }) => {
		if (number === 4) {
			assert.equal(github.issues.get(7)?.labels.includes("needs-owner"), false, actionLines().join("\n"));
			assert.equal(github.comments.length, 1);
			github.failWhen = () => undefined;
		}
	});
	stopAfter(7);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const readsOf = ticksThatRead(world);
	assert.deepEqual(readsOf(REF), [2, 3, 4, 5]);
	assert.deepEqual(readsOf(PULL), [1, 2, 5]);
	assert.deepEqual(readsOf(REVIEWS), [1, 5]);
	assert.deepEqual(readsOf(FILES), [1, 5]);
	assert.equal(actionLines().length, 2, actionLines().join("\n"));
	assert.match(actionLines()[0] ?? "", /run\/7.*HTTP 403/);
	assert.match(actionLines()[1] ?? "", /asked the owner .* still has a conflict/);
	assert.ok(github.issues.get(7)?.labels.includes("needs-owner"));
	assert.equal(github.comments.length, 2);
});

test("at the run limit a new comment asks the owner without a branch read", async () => {
	const { world, github, actionLines, stopAfter } = mergeWorld(api, { mostRunsForOneIssue: 2 });
	aBuilderRunEnded(github, 2, "ready");
	github.addComment(7, "Please change the greeting.");
	stopAfter(3);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(ticksThatRead(world)(REF), []);
	assert.deepEqual(actionLines(), [`${ALPHA}#7: asked the owner on #7: the newest request had 2 runs`]);
	assert.ok(github.issues.get(7)?.labels.includes("needs-owner"));
});

test("at the run limit a continuation after a death asks the owner without a branch read", async () => {
	const { world, github, actionLines, stopAfter } = mergeWorld(api, { mostRunsForOneIssue: 3 });
	aBuilderRunEnded(github, 2, "continue");
	aBuilderRunEnded(github, 3, "died");
	stopAfter(3);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(ticksThatRead(world)(REF), []);
	assert.equal(actionLines().length, 1, actionLines().join("\n"));
	assert.match(actionLines()[0] ?? "", /asked the owner .* alpha-7-builder-2 ended continue/);
	assert.ok(github.issues.get(7)?.labels.includes("needs-owner"));
});

test("a missing branch holds a cached head; its return alone makes the watch read reviews and checks again", async () => {
	const { world, github, pull, pushTo, approveOn, stopAfter, actionLines } = mergeWorld(api);
	pull.reportedHead = HEAD;
	pull.mergeableState = "clean";
	world.afterEachTick.push(({ number }) => {
		if (number === 2) {
			rmSync(join(world.repositories[0]?.bare ?? "", "refs/heads/run/7"));
		}
		if (number === 3) {
			approveOn(HEAD);
		}
		if (number === 6) {
			pushTo(HEAD);
		}
	});
	stopAfter(9);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.equal(actionLines().length, 2);
	assert.match(actionLines()[0] ?? "", /pull request #1 .*run\/7.*unavailable.*check the branch and read access/);
	assert.deepEqual(requestsOf(world.ticks[6]?.calls ?? []), [
		...IDLE_TICK_WITH_A_WAITING_PULL_REQUEST,
		REVIEWS,
		PULL,
		FILES,
	]);
	assert.ok(requestsOf(world.ticks[7]?.calls ?? []).includes(CHECKS));
	assert.equal(pull.mergedHead, HEAD);
	assert.equal(github.comments.length, 1);
});
