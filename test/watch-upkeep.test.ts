import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { answeredLine, topicLine } from "../github/guide-tasks.ts";
import { UPKEEP_LEASE } from "../github/upkeep-lease.ts";
import type { Exec } from "../host/exec.ts";
import { FIRST_LOOK_AFTER_MS, PASS_AFTER_A_FAILURE_MS, PASS_EACH_MS } from "../host/upkeep.ts";
import type { PassRequest, StartPass } from "../host/upkeep-process.ts";
import type { UpkeepDraft } from "../host/upkeep-topics.ts";
import { watchCommand } from "../host/watch.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import { apiPathOf, type FakeGitHub } from "./fake-gh.ts";
import { gitIn } from "./project-repository.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const MAIN = "main guides";
const READ_AT = "a".repeat(40);
const ENABLED = '{ "maintainer": "mac" }';
const A_WHILE_AFTER_THE_FIRST_PASS_MS = FIRST_LOOK_AFTER_MS + 5 * 60_000;
const THE_LABEL_THAT_PARKS_AN_ISSUE = "needs-owner";
const draft = (topic: string, ...runs: string[]): UpkeepDraft => ({
	topic,
	title: `What recent runs learned is in ${topic}`,
	body: `Finished runs reported something about ${topic}.`,
	readAt: READ_AT,
	runs,
});
const MAIN_GUIDES = draft(MAIN, "alpha-3-builder-1", "alpha-4-reviewer-2");
const TIDES = draft("docs/tides.md", "alpha-5-builder-1");

function upkeepWorld(rule: string | undefined, drafts: readonly UpkeepDraft[] = [MAIN_GUIDES, TIDES], parks = true) {
	const world = watchWorld([ALPHA], parks ? {} : { realPauseMs: 20 });
	const limits = { ...TIMES_LONGER_THAN_A_TEST, leaseMs: 300_000, renewMs: 60_000 };
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL, limits });
	const github = world.githubOf(ALPHA);
	if (rule) {
		github.repositoryFiles.set(".github/limen.json", rule);
	}
	world.afterEachTick.push(() => {
		for (const { labels } of parks ? upkeepIssues(github) : []) {
			labels.push(...(labels.includes(THE_LABEL_THAT_PARKS_AN_ISSUE) ? [] : [THE_LABEL_THAT_PARKS_AN_ISSUE]));
		}
	});
	const { now } = world.parts;
	let skippedMs = 0;
	const later = () => now() + skippedMs;
	Object.assign(world.parts, { now: later });
	github.now = later;
	const skip = (ms: number) => {
		skippedMs += ms;
	};
	const requests: PassRequest[] = [];
	const answers: (() => string)[] = [];
	const startPass: StartPass = async (request) => {
		requests.push(request);
		return (answers.shift() ?? (() => JSON.stringify(drafts)))();
	};
	Object.assign(world.parts, { startPass });
	const watchFor = (ms: number, more: Partial<WatchParts> = {}) => {
		const end = world.parts.now() + ms;
		const controller = new AbortController();
		const parts = { ...world.parts, ...more };
		const sleep: WatchParts["sleep"] = async (time, stop) => {
			await world.parts.sleep(time, stop);
			if (world.parts.now() >= end) {
				controller.abort();
			}
		};
		return watchCommand([], { ...parts, sleep }, controller.signal);
	};
	const said = () => world.lines.filter((line) => line.includes("upkeep"));
	return { world, github, requests, answers, watchFor, said, skip };
}

const upkeepIssues = (github: FakeGitHub) =>
	[...github.issues.values()].filter(({ labels }) => labels.includes("knowledge-maintenance"));
const creates = (github: FakeGitHub) =>
	github.calls.filter(({ argv }) => argv.includes("POST") && apiPathOf(argv) === `repos/${ALPHA}/issues`);
const close = (github: FakeGitHub, number: number) =>
	Object.assign(github.issues.get(number) ?? {}, { state: "closed", updated_at: new Date(github.now()).toISOString() });

test("with no setting the watch starts no pass, writes no reference and opens no issue; a place that this machine does not serve is no setting for it", async () => {
	for (const rule of [undefined, '{ "merge": "owner" }', '{ "maintainer": "linux" }']) {
		const { world, github, requests, watchFor } = upkeepWorld(rule);
		assert.equal(await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS), 0, world.lines.join("\n"));
		assert.deepEqual([requests.length, upkeepIssues(github).length], [0, 0]);
		assert.equal(gitIn(world.repositories[0]?.bare ?? "", "for-each-ref", UPKEEP_LEASE), "");
	}
});

test("a project that names a place gets one upkeep issue for its first topic: with the labels that start a maintainer there, the reports that it answers and its topic, written by the builder App", async () => {
	const { world, github, requests, watchFor, said } = upkeepWorld(ENABLED);
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	const [issue, ...more] = upkeepIssues(github);
	assert.ok(issue, world.lines.join("\n"));
	assert.deepEqual(more, []);
	assert.deepEqual(issue.labels.slice(0, 3), ["run:mac", "role:maintainer", "knowledge-maintenance"]);
	assert.ok(issue.body.includes(answeredLine(ALPHA, { readAt: READ_AT, runs: MAIN_GUIDES.runs })), issue.body);
	assert.ok(issue.body.includes(topicLine(ALPHA, MAIN)));
	assert.match(issue.body, /\n---\nRun loop · studio · [^·]+ · maintainer · fake\/fake-model off$/);
	assert.equal(issue.user.type, "Bot");
	assert.deepEqual(said(), [`${ALPHA}: upkeep: opened #${issue.number} for ${MAIN}, with 2 report(s)`]);
	const [request] = requests;
	assert.deepEqual([request?.repository, request?.markAuthor], [ALPHA, github.writer.login]);
	assert.ok(request?.environment.GH_TOKEN);
});

test("a machine with an engine profile named maintainer opens the issue with its label, so a maintainer works on that engine and other work on the default one", async () => {
	const { world, github, watchFor } = upkeepWorld(ENABLED);
	const engines = {
		maintainer: { ...FAKE_MODEL, model: "careful-model" },
		deep: { ...FAKE_MODEL, model: "deep-model" },
	};
	const limits = { ...TIMES_LONGER_THAN_A_TEST, leaseMs: 300_000, renewMs: 60_000 };
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL, engines, limits });
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	const [issue] = upkeepIssues(github);
	assert.ok(issue, world.lines.join("\n"));
	assert.deepEqual(
		issue.labels.filter((label) => label.startsWith("engine:")),
		["engine:maintainer"],
	);
	assert.match(issue.body, / · maintainer · fake\/careful-model off \(engine:maintainer\)$/);
});

test("a machine under its disk reserve starts no pass, because the clone of a pass needs room", async () => {
	const { world, requests, watchFor } = upkeepWorld(ENABLED);
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS, { readDisk: () => ({ available: 1n, size: 100n }) });
	assert.equal(requests.length, 0, world.lines.join("\n"));
});

test(
	"the issue that the watch opened starts a maintainer with no person: the run gets the guides and the reports as its task, and its pull request opens and stays open",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, watchFor } = upkeepWorld(ENABLED, [MAIN_GUIDES], false);
		await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS + 10 * 60_000);
		const [issue] = upkeepIssues(github);
		const run = `alpha-${issue?.number}-maintainer-1`;
		assert.ok(
			world.lines.some((line) => line.endsWith(`published ${run}: ready`)),
			world.lines.join("\n"),
		);
		const task = readFileSync(join(world.folderOf(run).record, "task.md"), "utf8");
		assert.ok(task.includes(MAIN_GUIDES.body) && task.includes("- Role: maintainer"), task);
		assert.deepEqual([github.pullRequests.length, github.pullRequests[0]?.state], [1, "open"]);
		assert.equal(github.comments.filter(({ user }) => user.type !== "Bot").length, 0);
	},
);

test("an open upkeep issue holds back other topics until it closes, then the next pass skips its reports and opens the next topic", async () => {
	const { world, github, requests, watchFor, skip, said, answers } = upkeepWorld(ENABLED);
	answers.push(
		() => JSON.stringify([MAIN_GUIDES]),
		() => JSON.stringify([TIDES]),
	);
	let passesSeen = 0;
	let skipsInTick = 0;
	world.afterEachTick.push(({ number }) => {
		if (requests.length > passesSeen) {
			passesSeen = requests.length;
			skipsInTick = number + 2;
		}
		if (number !== skipsInTick) {
			return;
		}
		if (passesSeen === 2) {
			const [first] = upkeepIssues(github);
			assert.ok(first);
			assert.equal(creates(github).length, 1);
			assert.equal(said()[1], `${ALPHA}: upkeep: opened no issue, because #${first.number} is still open`);
			close(github, first.number);
		}
		skip(PASS_EACH_MS);
	});
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS + 2 * PASS_EACH_MS);
	assert.ok(passesSeen >= 3);
	assert.deepEqual(
		upkeepIssues(github).map(({ title }) => title),
		[MAIN_GUIDES.title, TIDES.title],
	);
	for (const { number } of upkeepIssues(github)) {
		close(github, number);
	}
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	assert.equal(creates(github).length, 2);
});

test("a restart of the watch opens no second issue even if the open issue lost its topic and report lines", async () => {
	const { github, requests, watchFor, said } = upkeepWorld(ENABLED, [MAIN_GUIDES]);
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	const [first] = upkeepIssues(github);
	assert.ok(first);
	first.body = MAIN_GUIDES.body;
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	assert.equal(said()[1], `${ALPHA}: upkeep: opened no issue, because #${first.number} is still open`);
	assert.equal(requests.length, 2);
	assert.equal(creates(github).length, 1);
});

test("two watches on two machines open one issue for one topic", async () => {
	const { world, github, requests, watchFor } = upkeepWorld(ENABLED, [MAIN_GUIDES]);
	const other = join(world.runsRoot, "..", "other-machine");
	const environment = { ...world.parts.environment, LIMEN_RUNS_DIR: join(other, "runs"), XDG_DATA_HOME: other };
	const laptop = { environment, hostName: "laptop.local" };
	await Promise.all([
		watchFor(2 * A_WHILE_AFTER_THE_FIRST_PASS_MS),
		watchFor(2 * A_WHILE_AFTER_THE_FIRST_PASS_MS, laptop),
	]);
	assert.equal(requests.length, 2, world.lines.join("\n"));
	assert.equal(creates(github).length, 1);
});

test("when the reply to the create is lost, no watch creates again while the lease holds, and the next pass finds the issue", async () => {
	const { world, github, requests, watchFor, said } = upkeepWorld(ENABLED, [MAIN_GUIDES]);
	const gh = world.parts.gh;
	const losesTheFirstReply: Exec = (call) => {
		const answer = gh(call);
		const isTheCreate = call.argv.includes("POST") && apiPathOf(call.argv) === `repos/${ALPHA}/issues`;
		return isTheCreate ? { status: 1, stdout: "", stderr: "gh: HTTP 502\n" } : answer;
	};
	Object.assign(world.parts, { gh: losesTheFirstReply });
	await watchFor(FIRST_LOOK_AFTER_MS + 60_000);
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	assert.ok(requests.length >= 2);
	assert.equal(creates(github).length, 1, said().join("\n"));
	assert.equal(upkeepIssues(github).length, 1);
	assert.ok(said().some((line) => line.endsWith("the new upkeep issue failed (exit 1): gh: HTTP 502")));
});

test("a machine that slept between its last read and the create opens nothing, because its lease is over", async () => {
	const { world, github, watchFor, said, skip } = upkeepWorld(ENABLED, [MAIN_GUIDES]);
	const { gh } = world.parts;
	const sleepsAfterTheLastRead: Exec = (call) => {
		const answer = gh(call);
		skip(call.argv.includes("knowledge-maintenance") && call.argv[0] === "label" ? 3_600_000 : 0);
		return answer;
	};
	Object.assign(world.parts, { gh: sleepsAfterTheLastRead });
	await watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	assert.equal(creates(github).length, 0);
	assert.ok(said().some((line) => line.endsWith("opened no issue, because this machine lost its lease")));
});

test("a pass that fails or answers with something else opens nothing and is tried again later; an owner who takes the setting away while a pass runs gets no issue", async () => {
	const fails = upkeepWorld(ENABLED);
	fails.answers.push(
		() => {
			throw new Error("GitHub did not answer");
		},
		() => "[{}]",
	);
	await fails.watchFor(FIRST_LOOK_AFTER_MS + 2 * PASS_AFTER_A_FAILURE_MS - 120_000);
	assert.equal(creates(fails.github).length, 0);
	assert.match(fails.said()[0] ?? "", /upkeep: the pass failed: GitHub did not answer$/);
	assert.match(fails.said()[1] ?? "", /upkeep: the answer of the pass is not a list/);
	await fails.watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	assert.equal(creates(fails.github).length, 1);

	const off = upkeepWorld(ENABLED);
	off.answers.push(() => {
		off.github.repositoryFiles.delete(".github/limen.json");
		return JSON.stringify([MAIN_GUIDES]);
	});
	await off.watchFor(A_WHILE_AFTER_THE_FIRST_PASS_MS);
	assert.equal(creates(off.github).length, 0);
	assert.match(off.said()[0] ?? "", /the rule file no longer asks this machine for a maintainer$/);
});
