import assert from "node:assert/strict";
import { test } from "node:test";
import { type ListedIssue, pollRepository } from "../github/poll.ts";
import { whatMatters } from "../host/watch-reads.ts";
import { closeIssue } from "./fake-gh-issues.ts";
import { gitHubOfTheQuestion, PERSON, QUESTION_REPOSITORY } from "./question-world.ts";

const listed = (fields: Partial<ListedIssue> & { readonly number: number }): ListedIssue => ({
	labels: [],
	change: "c",
	updatedAt: "",
	...fields,
});

test("the list holds each open issue alone: a sub-issue on GitHub and its parent are listed like any other issue, and the close of a sub-issue does not move the change of its parent", () => {
	const github = gitHubOfTheQuestion();
	github.addIssue({ number: 40, user: PERSON });
	github.addIssue({ number: 41, user: PERSON, parent: 40 });
	github.addIssue({ number: 42, user: PERSON, parent: 40, labels: ["run:mac"] });
	const before = pollRepository(github.exec, QUESTION_REPOSITORY).issues;
	assert.deepEqual(
		before.map((issue) => Object.keys(issue).sort()),
		[40, 41, 42].map(() => ["change", "labels", "number", "updatedAt"]),
	);
	closeIssue(github, 41, "completed", undefined);
	const after = pollRepository(github.exec, QUESTION_REPOSITORY).issues;
	const changeOfTheParent = (issues: readonly ListedIssue[]) => issues.find((issue) => issue.number === 40)?.change;
	assert.equal(changeOfTheParent(after), changeOfTheParent(before));
	assert.deepEqual(whatMatters(after, { places: ["mac"], localIssues: [] }).issues, [42]);
});

test("the issues that matter: each issue with a label of a place of this machine, and each issue of a local run; the change of an issue is the change of its own list entry", () => {
	const issues = [
		listed({ number: 1, labels: ["run:mac"], change: "one" }),
		listed({ number: 2, labels: ["run:linux"] }),
		listed({ number: 3 }),
		listed({ number: 6, labels: ["bug", "run:mac"], change: "six" }),
	];
	const matter = whatMatters(issues, { places: ["mac"], localIssues: [12] });
	assert.deepEqual(matter.issues, [1, 6, 12]);
	assert.deepEqual(
		[matter.changeOf.get(1), matter.changeOf.get(6), matter.changeOf.get(12)],
		["one", "six", undefined],
	);
});
