import assert from "node:assert/strict";
import { test } from "node:test";
import {
	branchName,
	engineLabel,
	faultOfTheLabels,
	isKnowledgeMaintenance,
	labelsOfAMachine,
	parseRunId,
	placeLabel,
	readLabels,
	runId,
} from "../github/names.ts";
import { type Origin, originLine, originOfDocument, parseOriginLine } from "../github/origin.ts";

const origin: Origin = {
	run: "alpha-1712-builder-1",
	machine: "studio-1",
	sandbox: "OrbStack container",
	role: "builder",
	model: "opus-5-5 high",
};

test("a run name says the repository, the issue, the role and the attempt, and reads back", () => {
	const name = { repository: "corner-shop", issue: 1712, role: "reviewer", attempt: 2 } as const;
	assert.equal(runId(name), "corner-shop-1712-reviewer-2");
	assert.deepEqual(parseRunId("corner-shop-1712-reviewer-2"), name);
	assert.equal(parseRunId("alpha-1712-coordinator-1"), undefined);
	assert.equal(parseRunId("not a run"), undefined);
});

test("a branch name is the issue number only, so a new title never makes a second branch", () => {
	assert.equal(branchName(1712), "run/1712");
	assert.equal(branchName(9), "run/9");
});

test("the labels of an issue say where it runs and in which role, and that a person stopped it or marked it fast, in any case of the letters; the labels on:<machine>, state:running, state:approved and state:answered say nothing", () => {
	const labels = [placeLabel("mac"), "role:builder", "on:studio-1", "on:studio-2", "state:running", "bug"];
	assert.deepEqual(readLabels(labels), {
		place: "mac",
		role: "builder",
		engines: [],
		needsOwner: false,
		stop: false,
		fast: false,
	});
	assert.deepEqual(readLabels(["needs-owner", "review", "state:approved", "state:answered", "Stop", "Fast"]), {
		place: undefined,
		role: "builder",
		engines: [],
		needsOwner: true,
		stop: true,
		fast: true,
	});
	assert.deepEqual(readLabels(["Needs-Owner", "Run:mac", "Role:builder"]), {
		place: "mac",
		role: "builder",
		engines: [],
		needsOwner: true,
		stop: false,
		fast: false,
	});
});

test("the engine labels of an issue name their profiles, also more than one, so a live run keeps its issue readable", () => {
	assert.equal(engineLabel("deep"), "engine:deep");
	assert.deepEqual(readLabels(["run:mac", "engine:deep", "bug"]).engines, ["deep"]);
	assert.deepEqual(readLabels(["run:mac", "Engine:Deep"]).engines, ["Deep"]);
	assert.deepEqual(readLabels(["run:mac", "engine:deep", "engine:quick"]).engines, ["deep", "quick"]);
	assert.equal(faultOfTheLabels(["run:mac", "engine:deep", "engine:quick"]), undefined);
	assert.deepEqual(labelsOfAMachine(["mac"], ["deep", "quick"]).slice(0, 3), [
		"run:mac",
		"engine:deep",
		"engine:quick",
	]);
	assert.ok(!labelsOfAMachine(["mac"]).some((label) => label.startsWith("engine:")));
});

test("work of a maintainer is upkeep with or without the label knowledge-maintenance, so its reports open no more upkeep", () => {
	assert.equal(isKnowledgeMaintenance(["run:mac", "Knowledge-Maintenance"]), true);
	assert.equal(isKnowledgeMaintenance(["run:mac", "role:maintainer"]), true);
	assert.equal(isKnowledgeMaintenance(["run:mac", "role:builder"]), false);
	assert.equal(readLabels(["run:mac", "role:maintainer"]).role, "maintainer");
});

test("two labels of one kind, a role that does not exist, or a role that an issue cannot ask for, stop the read", () => {
	assert.throws(() => readLabels(["run:mac", "run:linux"]), /more than one "run:" label: mac, linux/);
	assert.throws(() => readLabels(["role:coordinator"]), /The role "coordinator" does not exist/);
	assert.throws(() => readLabels(["role:manager"]), /The role "manager" does not exist/);
	assert.throws(
		() => readLabels(["role:reviewer"]),
		/^Error: The role "reviewer" is not one that an issue can ask for\. The roles are: builder, maintainer\.$/,
	);
});

test("the fault of a set of labels is the reason for which its read stops, and labels that the read takes have none", () => {
	assert.equal(faultOfTheLabels(["run:mac", "role:builder", "needs-owner", "bug"]), undefined);
	assert.equal(faultOfTheLabels([]), undefined);
	assert.equal(
		faultOfTheLabels(["run:mac", "role:researcher"]),
		'The role "researcher" does not exist. The roles are: builder, maintainer.',
	);
	assert.equal(faultOfTheLabels(["run:mac", "Run:linux"]), 'The issue has more than one "run:" label: mac, linux.');
});

test("the origin line names the run, the machine, the sandbox, the role and the model, and reads back", () => {
	const line = "Run alpha-1712-builder-1 · studio-1 · OrbStack container · builder · opus-5-5 high";
	assert.equal(originLine(origin), line);
	assert.deepEqual(parseOriginLine(line), origin);
	assert.deepEqual(originOfDocument(`Some text\n\n---\n${line}\n`), origin);
	assert.equal(parseOriginLine("Run alpha-1712-builder-1 · studio-1"), undefined);
	assert.equal(parseOriginLine(`${line} · more`), undefined);
	assert.equal(originOfDocument("A comment that a person wrote"), undefined);
});

test("the origin line of a new document names the provider with the model, and the line of an older document with no provider still reads back with its run", () => {
	const withTheProvider = { ...origin, model: "pi-claude/claude-opus-5-5 high" };
	const line = "Run alpha-1712-builder-1 · studio-1 · OrbStack container · builder · pi-claude/claude-opus-5-5 high";
	assert.equal(originLine(withTheProvider), line);
	assert.deepEqual(originOfDocument(`Some text\n\n---\n${line}\n`), withTheProvider);
	const older = "Run alpha-1712-builder-1 · studio-1 · OrbStack container · builder · claude-opus-5-5 high";
	assert.equal(originOfDocument(`Some text\n\n---\n${older}\n`)?.run, "alpha-1712-builder-1");
	assert.equal(parseOriginLine(older)?.model, "claude-opus-5-5 high");
});

test("a fact that would break the origin line stops the write", () => {
	assert.throws(() => originLine({ ...origin, machine: "studio-1 · studio-2" }), /origin fact "machine"/);
	assert.throws(() => originLine({ ...origin, model: "opus\n5-5" }), /origin fact "model"/);
	assert.throws(() => originLine({ ...origin, sandbox: " " }), /origin fact "sandbox"/);
});
