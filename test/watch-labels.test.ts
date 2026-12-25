import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { labelsOfAMachine } from "../github/names.ts";
import type { Call } from "../host/exec.ts";
import { labelsOfEachRepositoryOnce } from "../host/watch-labels.ts";
import { BUILDER_OF_THE_WORLDS, fakeGitHub, pollOf, requestsOf } from "./fake-gh.ts";
import {
	ALPHA,
	BETA,
	COLOR_OF_A_LABEL_THAT_A_PERSON_CHOSE,
	FAKE_MODEL,
	theLabelsOfTheMachineExistIn,
	watchWorld,
} from "./watch-world.ts";

const PLACES = ["mac", "gpu"];
const CREATED = "created the labels of this machine that were missing";
const NOT_AGAIN = "The watch does not check the labels again before its restart.";
const REFUSED = "HTTP 403: Resource not accessible by integration";
const labelsPath = (repository: string) => `repos/${repository}/labels`;
const labelLines = (lines: readonly string[]) => lines.filter((line) => line.includes("labels"));
const labelWrites = (calls: readonly Call[]) =>
	calls.filter((call) => call.argv[0] === "label").map((call) => call.argv.join(" "));
const ticksThatAsk = (world: ReturnType<typeof watchWorld>, path: string) =>
	world.ticks.filter((tick) => requestsOf(tick.calls).includes(path)).map((tick) => tick.number);

function worldThatStopsAfter(ticks: number, repositories: readonly string[] = [ALPHA]) {
	const world = watchWorld([ALPHA, BETA]);
	world.writeConfig({ repositories, places: PLACES, engine: FAKE_MODEL });
	world.afterEachTick.push((tick) => {
		if (tick.number === ticks) {
			world.controller.abort();
		}
	});
	return world;
}

test("the watch creates each missing label of the machine as the builder App when it starts to serve a repository, at its start and when the repository is new in the configuration file, with one read of the labels for each repository in all ticks", async () => {
	const world = worldThatStopsAfter(5);
	const [alpha, beta] = [world.githubOf(ALPHA), world.githubOf(BETA)];
	beta.labels.set("bug", "d73a4a");
	beta.labels.set("Review", COLOR_OF_A_LABEL_THAT_A_PERSON_CHOSE);
	beta.labels.set("stop", "b60205");
	world.afterEachTick.push((tick) => {
		if (tick.number === 2) {
			world.writeConfig({ repositories: [ALPHA, BETA], places: PLACES, engine: FAKE_MODEL });
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual([...alpha.labels.keys()], ["run:mac", "run:gpu", "needs-owner", "review", "stop", "fast"]);
	assert.deepEqual(labelWrites(world.calls), [
		`label create run:mac --repo ${ALPHA}`,
		`label create run:gpu --repo ${ALPHA}`,
		`label create needs-owner --repo ${ALPHA}`,
		`label create review --repo ${ALPHA}`,
		`label create stop --repo ${ALPHA}`,
		`label create fast --repo ${ALPHA}`,
		`label create run:mac --repo ${BETA}`,
		`label create run:gpu --repo ${BETA}`,
		`label create needs-owner --repo ${BETA}`,
		`label create fast --repo ${BETA}`,
	]);
	const writers = world.calls
		.filter((call) => call.argv[0] === "label")
		.map((call) => alpha.users.get(call.environment?.GH_TOKEN ?? "")?.login);
	assert.deepEqual([...new Set(writers)], [BUILDER_OF_THE_WORLDS.login]);
	assert.deepEqual(
		[...beta.labels].slice(0, 3),
		[
			["bug", "d73a4a"],
			["Review", COLOR_OF_A_LABEL_THAT_A_PERSON_CHOSE],
			["stop", "b60205"],
		],
		"a label that exists keeps its name and its color, also when its name differs in case",
	);
	assert.deepEqual([...beta.labels.keys()].slice(3), ["run:mac", "run:gpu", "needs-owner", "fast"]);
	assert.deepEqual(ticksThatAsk(world, labelsPath(ALPHA)), [1]);
	assert.deepEqual(ticksThatAsk(world, labelsPath(BETA)), [3], "the first tick that serves the new repository");
	assert.deepEqual(ticksThatAsk(world, pollOf(BETA)), [3, 4, 5]);
	assert.deepEqual(labelLines(world.lines), [
		`${ALPHA}: ${CREATED}: run:mac, run:gpu, needs-owner, review, stop, fast.`,
		`${BETA}: ${CREATED}: run:mac, run:gpu, needs-owner, fast.`,
	]);
});

test("the watch creates one engine label for each profile of its machine, and none for a profile of another machine", async () => {
	const world = worldThatStopsAfter(1);
	const engines = { deep: { ...FAKE_MODEL, model: "large-model" }, quick: FAKE_MODEL };
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL, engines });
	const alpha = world.githubOf(ALPHA);
	alpha.labels.set("engine:other", COLOR_OF_A_LABEL_THAT_A_PERSON_CHOSE);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(
		[...alpha.labels.keys()],
		["engine:other", "run:mac", "engine:deep", "engine:quick", "needs-owner", "review", "stop", "fast"],
	);
});

test("a repository that has each label of the machine costs one read of its labels in all ticks, and gets no write and no line", async () => {
	const world = worldThatStopsAfter(3);
	theLabelsOfTheMachineExistIn(world.githubOf(ALPHA), PLACES);
	const before = [...world.githubOf(ALPHA).labels];
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(ticksThatAsk(world, labelsPath(ALPHA)), [1]);
	assert.deepEqual(requestsOf(world.ticks[0]?.calls ?? []), [labelsPath(ALPHA), pollOf(ALPHA)]);
	assert.deepEqual(labelWrites(world.calls), []);
	assert.deepEqual([...world.githubOf(ALPHA).labels], before);
	assert.deepEqual(labelLines(world.lines), []);
});

test("a read of the labels that fails does not stop the watch: one line names the labels, the command that creates them and the failure, no label is created there, no later tick reads the labels again, and the other repository gets its labels", async () => {
	const world = worldThatStopsAfter(4, [ALPHA, BETA]);
	const alpha = world.githubOf(ALPHA);
	alpha.failWhen = (argv) => (argv.includes(labelsPath(ALPHA)) ? "HTTP 502: Bad Gateway" : undefined);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(labelLines(world.lines), [
		`${ALPHA}: the labels of this machine were not read: run:mac, run:gpu, needs-owner, review, stop, fast. ${NOT_AGAIN} limen repo add ${ALPHA} creates each missing label. The reason: the label read failed (exit 1): HTTP 502: Bad Gateway`,
		`${BETA}: ${CREATED}: run:mac, run:gpu, needs-owner, review, stop, fast.`,
	]);
	assert.deepEqual(ticksThatAsk(world, labelsPath(ALPHA)), [1]);
	assert.deepEqual([...alpha.labels.keys()], []);
	assert.deepEqual(ticksThatAsk(world, pollOf(ALPHA)), [1, 2, 3, 4], "each tick still serves the repository");
	assert.equal(world.lines.filter((line) => line.includes("The tick failed")).length, 0, world.lines.join("\n"));
});

test("a label that cannot be created does not stop the watch: the other labels are created, one line names each label that is still missing, the command that creates it and each failure, and no later tick tries again", async () => {
	const world = worldThatStopsAfter(4);
	const alpha = world.githubOf(ALPHA);
	alpha.failWhen = (argv) => (argv[0] === "label" && ["review", "stop"].includes(argv[2] ?? "") ? REFUSED : undefined);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(labelLines(world.lines), [
		`${ALPHA}: ${CREATED}: run:mac, run:gpu, needs-owner, fast. labels of this machine are missing: review, stop. ${NOT_AGAIN} limen repo add ${ALPHA} creates each missing label. The reason: the label review failed (exit 1): ${REFUSED}; the label stop failed (exit 1): ${REFUSED}`,
	]);
	assert.deepEqual([...alpha.labels.keys()], ["run:mac", "run:gpu", "needs-owner", "fast"]);
	assert.deepEqual(ticksThatAsk(world, labelsPath(ALPHA)), [1]);
	assert.equal(labelWrites(world.calls).length, 6, "one create for each missing label, in the first tick only");
	assert.deepEqual(ticksThatAsk(world, pollOf(ALPHA)), [1, 2, 3, 4], "each tick still serves the repository");
});

test("a repository whose writer does not work is not checked, and it is checked once in the first tick in which its writer works", () => {
	const github = fakeGitHub(ALPHA, join(mkdtempSync(join(tmpdir(), "limen-watch-labels-")), "alpha.git"));
	const lines: string[] = [];
	const makeSureOfTheLabels = labelsOfEachRepositoryOnce(labelsOfAMachine(["mac"]), (line) => lines.push(line));
	const host = { gh: github.exec, repository: ALPHA };
	makeSureOfTheLabels([ALPHA], new Map([[ALPHA, "The App is not installed."]]));
	makeSureOfTheLabels([], new Map([[ALPHA, host]]));
	assert.deepEqual(github.calls, []);
	makeSureOfTheLabels([ALPHA], new Map([[ALPHA, host]]));
	makeSureOfTheLabels([ALPHA], new Map([[ALPHA, host]]));
	assert.deepEqual(requestsOf(github.calls), [
		labelsPath(ALPHA),
		`label create run:mac --repo ${ALPHA}`,
		`label create needs-owner --repo ${ALPHA}`,
		`label create review --repo ${ALPHA}`,
		`label create stop --repo ${ALPHA}`,
		`label create fast --repo ${ALPHA}`,
	]);
	assert.deepEqual(lines, [`${ALPHA}: ${CREATED}: run:mac, needs-owner, review, stop, fast.`]);
});
