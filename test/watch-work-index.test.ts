import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readOperations, withResources } from "../extension/guarded-files.ts";
import { guardOf } from "../extension/path-guard.ts";
import { LOCAL_RUN_FILE, RESULT_FILE, TASK_FILE, WORK_INDEX_FILE } from "../extension/record.ts";
import { WATCH_LOCK_FILE, watchGeneration } from "../extension/watch-lock.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { readWorkIndex, WORK_INDEX } from "../extension/work-index.ts";
import { advanceWatchGeneration, liveWatchOf, takeWatchLock } from "../host/lock-file.ts";
import { localRunsHere } from "../host/machine.ts";
import { watchCommand } from "../host/watch.ts";
import { branchHead, requestsOf } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { asTheApps, mergeWorld } from "./merge-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import {
	ALPHA,
	BETA,
	FAKE_MODEL,
	LIMITS_WITH_A_RETRY_AT_ONCE,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const WAIT = "Fake engine: wait-for-the-test";
const NEXT = "b".repeat(40);
const unavailable = /index.md unavailable/;

function reader(world: ReturnType<typeof watchWorld>, run: string, repository = ALPHA) {
	const { record, work, code } = world.folderOf(run, repository);
	assert.ok(existsSync(record), world.lines.join("\n"));
	const file = join(record, WORK_INDEX_FILE);
	const operations = withResources(readOperations(guardOf([code], "read")), realpathSync(record));
	const fixed = [join(work, FIXED_PROMPT_FILE), join(record, TASK_FILE), join(record, LOCAL_RUN_FILE)];
	const assignment = () => fixed.map((path) => readFileSync(path, "utf8"));
	const read = async () => String(await operations.readFile(WORK_INDEX));
	return { file, record, read, assignment, operations };
}

const config = (repositories: string[]) => ({ repositories, engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST });

for (const mode of ["denied", "missing state", "invalid", "unchanged invalid"] as const) {
	test(`coordinator observation veto: ${mode}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const world = watchWorld([ALPHA, BETA]);
		const both = { ...config([ALPHA, BETA]), limits: { ...TIMES_LONGER_THAN_A_TEST, mostRunsAtOneTime: 4 } };
		world.writeConfig(both);
		const alpha = world.githubOf(ALPHA);
		alpha.addIssue({ number: 1, labels: ["run:mac"], body: WAIT });
		const second = alpha.addIssue({ number: 2, labels: ["run:mac"], body: WAIT });
		const beta = world.githubOf(BETA);
		beta.addIssue({ number: 7, labels: ["run:mac"], body: WAIT });
		const vetoTick = mode === "unchanged invalid" ? 3 : 2;
		const issueReadFails = mode === "denied" || mode === "missing state";
		let tick = 0;
		let triggered = false;
		function interruptObservation() {
			if (!issueReadFails) {
				world.writeConfig({ repositories: "uncertain" });
			}
			alpha.failWhen = (argv) => {
				if (tick === vetoTick - 1 && argv.some((part) => part.endsWith("/issues/2"))) {
					triggered = true;
					if (mode === "denied") {
						return "403 forbidden";
					}
					if (mode === "missing state") {
						Object.assign(second, { state: undefined });
					} else {
						world.writeConfig(both);
					}
				}
				return undefined;
			};
		}
		const sleep = async () => {
			tick++;
			const runs = [1, 2].map((number) => reader(world, `alpha-${number}-builder-1`));
			const other = reader(world, "beta-7-builder-1", BETA);
			if (tick === 1) {
				for (const run of runs) {
					assert.match(await run.read(), /#1 /);
				}
				assert.match(await other.read(), /#7 /);
				interruptObservation();
			} else if (tick <= vetoTick) {
				assert.equal(triggered, tick === vetoTick);
				for (const run of runs) {
					await assert.rejects(run.read(), unavailable);
				}
				if (issueReadFails) {
					assert.match(await other.read(), /#7 /);
				} else {
					await assert.rejects(other.read(), unavailable);
				}
				if (tick === vetoTick) {
					alpha.failWhen = () => undefined;
					second.state = "open";
					alpha.addIssue({ number: 3, title: "Alpha after recovery" });
					beta.addIssue({ number: 8 });
				}
			} else {
				for (const run of runs) {
					assert.match(await run.read(), /Alpha after recovery/);
				}
				assert.match(await other.read(), /#8 open,/);
				world.controller.abort();
			}
		};
		try {
			assert.equal(await watchCommand([], { ...world.parts, now: Date.now, sleep }, world.controller.signal), 0);
			assert.equal(tick, vetoTick + 1);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	});
}

test("ticks in one millisecond invalidate earlier indexes without replacing the watch lock", (t) => {
	const root = tempFolderOfATest("work-index-lock-");
	const lock = takeWatchLock(root);
	assert.ok(typeof lock === "object");
	const line = () => readFileSync(join(root, WATCH_LOCK_FILE), "utf8");
	const before = line();
	const now = Date.now();
	t.mock.method(Date, "now", () => now);
	const ids = new Set([watchGeneration(root)?.id]);
	for (let i = 0; i < 3; i++) {
		advanceWatchGeneration(root);
		ids.add(watchGeneration(root)?.id);
	}
	assert.equal(ids.size, 4);
	assert.equal(line(), before);
	assert.equal(liveWatchOf(root), process.pid);
	lock.release();
	assert.throws(() => advanceWatchGeneration(root), /no longer holds/);
});

test(
	"a removed repository loses its index before the other repository gets a new writer",
	TEST_THAT_STARTS_PROCESSES,
	async (t) => {
		const gamma = "octo/gamma";
		const world = watchWorld([ALPHA, gamma]);
		asTheApps(world, api, false);
		world.writeConfig(config([ALPHA, gamma]));
		world.githubOf(ALPHA).addIssue({ number: 7, labels: ["run:mac"], body: WAIT });
		const run = () => reader(world, "alpha-7-builder-1");
		const fetch = globalThis.fetch;
		let during: string | undefined;
		let tick = 0;
		const sleep = async () => {
			tick++;
			if (tick === 1) {
				assert.match(await run().read(), /#7 /);
				world.writeConfig(config([gamma]));
				t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
					during ??= await run().read().catch(String);
					return fetch(...args);
				});
				return;
			}
			world.controller.abort();
			assert.ok(world.lines.includes(`config: no longer watching ${ALPHA}.`));
			assert.match(during ?? "no writer request", unavailable);
		};
		try {
			assert.equal(await watchCommand([], { ...world.parts, sleep }, world.controller.signal), 0);
			assert.equal(tick, 2);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

for (const failure of ["configuration", "post-claim issue read"]) {
	const name = `a queued start's failed ${failure} rules out its repository's whole observation until the next poll`;
	test(name, TEST_THAT_STARTS_PROCESSES, async () => {
		const world = watchWorld([ALPHA, BETA]);
		const both = { ...config([ALPHA, BETA]), limits: { ...TIMES_LONGER_THAN_A_TEST, mostRunsAtOneTime: 3 } };
		world.writeConfig(both);
		const alpha = world.githubOf(ALPHA);
		const beta = world.githubOf(BETA);
		alpha.addIssue({ number: 1, labels: ["run:mac"], body: WAIT });
		beta.addIssue({ number: 7, labels: ["run:mac"], body: WAIT });
		const run = () => reader(world, "alpha-1-builder-1");
		const reason = failure === "configuration" ? "Cannot confirm the current configuration" : "the issue read failed";
		let atRefusal: string | undefined;
		const print = (line: string) => {
			world.parts.print(line);
			if (line.includes(`${ALPHA}#2: claim-and-start failed: ${reason}`)) {
				atRefusal = readFileSync(run().file, "utf8");
				if (failure === "configuration") {
					world.writeConfig(both);
				}
			}
		};
		let tick = 0;
		const sleep = async () => {
			tick++;
			if (tick === 1) {
				assert.match(await run().read(), /#1 /);
				alpha.addIssue({ number: 2, labels: ["run:mac"], body: WAIT });
				beta.addIssue({ number: 8 });
				beta.failWhen = (argv) => {
					if (!argv.includes("graphql")) {
						return undefined;
					}
					if (failure === "configuration") {
						world.writeConfig(config([BETA]));
					} else {
						alpha.failWhen = (args) => (args.includes(`repos/${ALPHA}/issues/2`) ? "403 forbidden" : undefined);
					}
					return undefined;
				};
			} else if (tick === 2) {
				assert.ok(atRefusal, world.lines.join("\n"));
				await assert.rejects(run().read(), unavailable);
				assert.ok(!existsSync(run().file));
				writeFileSync(run().file, atRefusal);
				await assert.rejects(run().read(), unavailable);
				assert.match(await reader(world, "beta-7-builder-1", BETA).read(), /#8 /);
				beta.failWhen = () => undefined;
				alpha.failWhen = () => undefined;
				alpha.addIssue({ number: 3 });
			} else {
				assert.match(await run().read(), /#3 /);
				assert.match(await reader(world, "alpha-2-builder-1").read(), /#3 /);
				world.controller.abort();
			}
		};
		try {
			assert.equal(await watchCommand([], { ...world.parts, print, sleep }, world.controller.signal), 0);
			assert.equal(tick, 3);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	});
}

test(
	"a 403 revokes a readable index even when its record is read-only, until a fresh observation",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		world.writeConfig(config([ALPHA]));
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac"], body: WAIT });
		const { record } = world.folderOf("alpha-7-builder-1");
		let mode = 0;
		let old = "";
		let tick = 0;
		const sleep = async () => {
			const run = reader(world, "alpha-7-builder-1");
			tick++;
			if (tick === 1) {
				assert.match(await run.read(), /#7 /);
				old = readFileSync(run.file, "utf8");
				mode = statSync(record).mode;
				chmodSync(record, 0o555);
				github.failWhen = (argv) => (argv.includes("graphql") ? "403 forbidden" : undefined);
			} else if (tick === 2) {
				assert.match(world.lines.join("\n"), /403 forbidden/);
				if (process.getuid?.() === 0) {
					writeFileSync(run.file, old);
				}
				assert.equal(readFileSync(run.file, "utf8"), old);
				await assert.rejects(run.read(), unavailable);
				chmodSync(record, mode);
				github.failWhen = () => undefined;
				github.addIssue({ number: 9 });
			} else {
				assert.match(await run.read(), /#9 /);
				world.controller.abort();
			}
		};
		try {
			assert.equal(await watchCommand([], { ...world.parts, sleep }, world.controller.signal), 0);
			assert.equal(tick, 3);
		} finally {
			if (mode) {
				chmodSync(record, mode);
			}
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test(
	"same-named runs lose the index independently on failed reads, removal and replacement",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const other = "rook/alpha";
		const both = [ALPHA, other];
		const world = watchWorld(both);
		world.writeConfig(config(both));
		for (const [i, repo] of both.entries()) {
			const github = world.githubOf(repo);
			github.databaseId = 100 + i;
			github.addIssue({ number: 7, labels: ["run:mac"], body: WAIT });
			github.addIssue({ number: 10 + i, title: "private title", body: "private body" });
		}
		const github = world.githubOf(ALPHA);
		const first = () => reader(world, "alpha-7-builder-1");
		const second = () => reader(world, "alpha-7-builder-1", other);
		let tick = 0;
		const sleep = async () => {
			tick++;
			if (tick === 6) {
				await assert.rejects(second().read(), unavailable);
			} else {
				assert.match(await second().read(), /rook\/alpha:[\s\S]*#11 /);
				assert.doesNotMatch(await second().read(), /octo|#10 |private body|ghs_/);
			}
			if (tick === 1 || tick === 7) {
				assert.match(await first().read(), /octo\/alpha:[\s\S]*#10 /);
				assert.doesNotMatch(await first().read(), /rook|#11 |private body|ghs_/);
				await assert.rejects(first().operations.readFile(second().file));
			} else {
				await assert.rejects(first().read(), unavailable);
			}
			if (tick === 1) {
				github.failWhen = (argv) => (argv.includes("graphql") ? "403 forbidden" : undefined);
			} else if (tick === 2) {
				github.failWhen = () => undefined;
				github.databaseId = 999;
			} else if (tick === 3) {
				github.databaseId = 100;
				world.writeConfig(config([other]));
			} else if (tick === 4) {
				world.writeConfig(config(both));
				github.failWhen = (argv) => (argv.some((part) => part.endsWith("/issues/7")) ? "403" : undefined);
			} else if (tick === 5) {
				github.failWhen = () => undefined;
				world.writeConfig({ repositories: "uncertain" });
			} else if (tick === 6) {
				world.writeConfig(config(both));
			} else {
				world.controller.abort();
			}
		};
		try {
			assert.equal(await watchCommand([], { ...world.parts, now: Date.now, sleep }, world.controller.signal), 0);
			assert.equal(tick, 7);
			assert.equal(localRunsHere(world.runsRoot).length, 2);
			for (const run of [first(), second()]) {
				assert.ok(!existsSync(run.file));
				await assert.rejects(run.read(), unavailable);
			}
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

for (const [failure, malformed] of [
	["403", undefined],
	["missing labels", { number: 7, state: "open" }],
	["malformed label", { number: 7, state: "open", labels: [{}] }],
	["missing state", { number: 7, labels: [] }],
	["unknown state", { number: 7, state: "unknown", labels: [] }],
	["missing number", { state: "open", labels: [] }],
	["wrong issue number", { number: 8, state: "open", labels: [] }],
] as const) {
	test(
		`final issue read before merge: ${failure} denies a sibling's index until a fresh poll`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const { world, github, pull, pushTo, approveOn } = mergeWorld(api);
			const head = branchHead(world.repositories[0]?.bare ?? "", "main");
			assert.ok(head);
			pushTo(head);
			approveOn(head);
			github.addIssue({ number: 8, labels: ["run:mac"], body: WAIT });
			let tick = 0;
			const sleep = async () => {
				const sibling = reader(world, "alpha-8-builder-1");
				tick++;
				if (tick <= 2) {
					assert.ok((await sibling.read()).includes(`PR #1, run/7 ${head}`));
					if (!malformed) {
						github.failWhen = (argv) => (argv.includes(`repos/${ALPHA}/issues/7`) ? "403 forbidden" : undefined);
					}
				} else if (tick === 3) {
					assert.match(
						world.lines.join("\n"),
						malformed ? /landing deferred:/ : /landing deferred: the read of the issue #7 failed .*403 forbidden/,
					);
					assert.equal(pull.mergedHead, undefined);
					await assert.rejects(sibling.read(), unavailable);
					github.failWhen = () => undefined;
					github.addIssue({ number: 9 });
				} else {
					assert.match(await sibling.read(), /#9 open,/);
					if (tick === 5) {
						assert.equal(pull.mergedHead, head, world.lines.join("\n"));
						world.controller.abort();
					}
				}
			};
			const gh: typeof world.parts.gh = (call) => {
				const answer = world.parts.gh(call);
				return tick === 2 && malformed && call.argv.includes(`repos/${ALPHA}/issues/7`)
					? { ...answer, stdout: JSON.stringify(malformed) }
					: answer;
			};
			try {
				const parts = { ...world.parts, gh, sleep, limits: LIMITS_WITH_A_RETRY_AT_ONCE };
				assert.equal(await watchCommand([], parts, world.controller.signal), 0);
				assert.equal(tick, 5);
			} finally {
				stopTheLiveEnginesIn(world.runsRoot);
			}
		},
	);
}

test(
	"concurrent roles see a later publication without moving the review, checkout or gate",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, pull, pushTo } = mergeWorld(api, { rule: '{"review":"always"}' });
		const head = branchHead(world.repositories[0]?.bare ?? "", "main");
		assert.ok(head);
		pushTo(head);
		const issue = github.issues.get(7);
		assert.ok(issue);
		issue.body = "Fake reviewer waits";
		github.addIssue({ number: 8, labels: ["run:mac"], body: WAIT });
		const review = () => reader(world, "alpha-7-reviewer-2");
		const builder = () => reader(world, "alpha-8-builder-1");
		let before: string[] = [];
		let tick = 0;
		const index = async (record: string) => String(await readWorkIndex(realpathSync(record), world.parts.now));
		const sleep = async (ms: number) => {
			if (tick === 3) {
				if (pull.reviews.length) {
					world.controller.abort();
				}
				return world.parts.sleep(ms);
			}
			if (!existsSync(world.folderOf("alpha-7-reviewer-2").record)) {
				assert.ok(world.ticks.length < 8, world.lines.join("\n"));
				return world.parts.sleep(ms);
			}
			tick++;
			const calls = world.calls.length;
			const [reviewerText, builderText] = await Promise.all([index(review().record), index(builder().record)]);
			assert.equal(world.calls.length, calls);
			assert.ok(reviewerText.includes(`Assigned review stays on PR #1 ${head}`));
			assert.doesNotMatch(builderText, /Assigned review/);
			if (tick === 1) {
				before = review().assignment();
				assert.ok(builderText.includes(`PR #1, run/7 ${head}`), builderText);
				github.addIssue({ number: 77, title: "Arrived after start" });
				pushTo(NEXT);
			} else if (tick === 2) {
				assert.ok(reviewerText.includes(`run/7 ${NEXT} (differs from assigned review)`), reviewerText);
				assert.match(builderText, /Arrived after start/);
				assert.ok(builderText.includes(NEXT));
				pull.state = "closed";
			} else {
				assert.match(reviewerText, /Absence does not prove a merge/);
				assert.match(reviewerText, /#7 .*no PR observed/);
				assert.doesNotMatch(reviewerText, new RegExp(NEXT));
				assert.deepEqual(review().assignment(), before);
				assert.equal(pull.reviews.length, 0);
				assert.ok(!existsSync(join(review().record, RESULT_FILE)));
				pull.state = "open";
				writeFileSync(join(review().record, "go-on"), "");
			}
		};
		try {
			assert.equal(await watchCommand([], { ...world.parts, sleep }, world.controller.signal), 0);
			assert.equal(tick, 3);
			const votes = pull.reviews.map(({ state, commit_id }) => [state, commit_id]);
			assert.deepEqual(votes, [["APPROVED", head]], world.lines.join("\n"));
			assert.equal(pull.mergedHead, undefined);
			assert.ok(!existsSync(review().file));
			assert.equal(world.localRun("alpha-7-reviewer-2").review.commit, head);
			assert.equal(requestsOf(world.calls).filter((path) => path?.includes("/merge")).length, 0);
			assert.equal(world.lines.filter((line) => line.includes("claimed attempt")).length, 2);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test(
	"a restarted watch serves a surviving run only after a new successful observation",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		world.writeConfig(config([ALPHA]));
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac"], body: WAIT });
		const folder = world.folderOf("alpha-7-builder-1");
		let old = "";
		const once = async (check: () => Promise<void>) => {
			const controller = new AbortController();
			const sleep = async () => {
				controller.abort();
				await check();
			};
			assert.equal(await watchCommand([], { ...world.parts, sleep }, controller.signal), 0);
		};
		const path = join(folder.record, WORK_INDEX_FILE);
		const read = async () => String(await readWorkIndex(realpathSync(folder.record), world.parts.now));
		try {
			await once(async () => {
				assert.match(await read(), /#7 /);
				old = readFileSync(path, "utf8");
			});
			writeFileSync(path, old);
			await assert.rejects(read(), unavailable);
			github.failWhen = () => "access lost";
			await once(() => assert.rejects(read(), unavailable));
			github.failWhen = () => undefined;
			github.addIssue({ number: 9, title: "After restart" });
			await once(async () => assert.match(await read(), /After restart/));
			assert.ok(!existsSync(path));
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);
