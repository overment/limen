import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { localRunsHere, readRunsFolder, removeOldRuns } from "../host/machine.ts";
import { isOver, markOver } from "../host/run-folder.ts";
import { watchCommand } from "../host/watch.ts";
import { runMarksOf } from "./fake-gh.ts";
import { DAY_MS, putRun } from "./runs-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const FIRST = "rook/app";
const SECOND = "octo/app";
const RUN = "app-1-builder-1";

function sameName() {
	const repositories = [FIRST, SECOND];
	const world = watchWorld(repositories);
	world.writeConfig({ repositories, engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST });
	const start = (repository: string, body = "") => {
		const github = world.githubOf(repository);
		github.addIssue({ number: 1, title: repository, labels: ["run:mac"], body });
		const user = { login: repository.split("/")[0] ?? "", type: "User" } as const;
		github.organizationId = `org-${user.login}`;
		github.databaseId = repository === FIRST ? 123 : 456;
		github.permissions.set(user.login, "write");
		github.permissions.set("guest", repository === FIRST ? "maintain" : "read");
		github.addIssue({ number: 2, title: `Near ${repository}`, user });
		github.addIssue({ number: 3, title: `Guest ${repository}`, user: { login: "guest", type: "User" } });
	};
	const outcomes = (repository: string) => runMarksOf(world.githubOf(repository), 1).map((mark) => mark.outcome);
	const folderOf = (repository: string) => {
		const found = readRunsFolder(world.runsRoot).runs.filter(({ facts }) => facts.repository === repository);
		const [local] = found;
		assert.ok(local && found.length === 1, world.lines.join("\n"));
		assert.equal(local.facts.run, RUN);
		return local.folder;
	};
	const watchUntil = async (done: () => boolean) => {
		const controller = new AbortController();
		const sleep = async (ms: number) => {
			if (done() || world.controller.signal.aborted || world.lines.some((line) => line.includes(": died"))) {
				controller.abort();
			}
			await world.parts.sleep(ms);
		};
		assert.equal(await watchCommand([], { ...world.parts, sleep }, controller.signal), 0);
	};
	return { runsRoot: world.runsRoot, lines: world.lines, start, outcomes, folderOf, watchUntil };
}

test("a restarted watch finishes the second app while the first still works", TEST_THAT_STARTS_PROCESSES, async () => {
	const { start, outcomes, runsRoot, folderOf, watchUntil, lines } = sameName();
	start(FIRST, "Fake engine: wait-for-the-test");
	start(SECOND, "Fake engine: wait-for-the-test");
	await watchUntil(() => true);
	assert.equal(localRunsHere(runsRoot).filter((local) => local.processAlive).length, 2, lines.join("\n"));
	const first = folderOf(FIRST);
	const second = folderOf(SECOND);
	assert.notEqual(first.root, second.root);
	assert.equal(localRunsHere(runsRoot)[0]?.facts.repository, FIRST, "the run that must publish is not the first match");
	for (const repository of [FIRST, SECOND]) {
		const task = readFileSync(join(folderOf(repository).record, "task.md"), "utf8");
		assert.ok(task.includes(`Issue #1: ${repository}`), task);
		assert.ok(task.includes(`#2 open "Near ${repository}"`), task);
		assert.equal(task.includes(`#3 open "Guest ${repository}"`), repository === FIRST, task);
		assert.ok(!task.includes(repository === FIRST ? SECOND : FIRST), task);
	}
	writeFileSync(join(second.record, "go-on"), "");
	await watchUntil(() => isOver(second.record));
	assert.deepEqual(outcomes(SECOND), ["ready"]);
	assert.deepEqual(outcomes(FIRST), []);
	assert.deepEqual(
		localRunsHere(runsRoot).map((local) => local.folder),
		[first],
	);
	writeFileSync(join(first.record, "go-on"), "");
	await watchUntil(() => isOver(first.record));
	assert.deepEqual(outcomes(FIRST), ["ready"]);
	assert.deepEqual(localRunsHere(runsRoot), []);
	const now = Date.now();
	markOver(second.record, now - 15 * DAY_MS);
	removeOldRuns(runsRoot, now, () => undefined);
	assert.equal(existsSync(second.root), true);
	assert.ok(isOver(first.record));
});

test("a retained app folder does not prevent the other app from starting", TEST_THAT_STARTS_PROCESSES, async () => {
	const { start, outcomes, runsRoot, folderOf, watchUntil } = sameName();
	start(FIRST);
	await watchUntil(() => localRunsHere(runsRoot).length === 0);
	assert.deepEqual(outcomes(FIRST), ["ready"]);
	const first = folderOf(FIRST);
	const legacy = putRun(runsRoot, { repository: "third/app", issue: 1, started: 1, over: Date.now() });
	start(SECOND);
	await watchUntil(() => localRunsHere(runsRoot).length === 0);
	assert.deepEqual(outcomes(SECOND), ["ready"]);
	assert.ok(isOver(folderOf(SECOND).record));
	assert.ok(isOver(first.record));
	assert.equal(folderOf("third/app").root, join(runsRoot, legacy));
});
