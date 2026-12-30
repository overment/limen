import assert from "node:assert/strict";
import { test } from "node:test";
import type { ListedIssue } from "../github/poll.ts";
import { whatMatters } from "../host/watch-reads.ts";

const listed = (fields: Partial<ListedIssue> & { readonly number: number }): ListedIssue => ({
	labels: [],
	change: "c",
	comments: 0,
	updatedAt: "",
	blockedBy: [],
	...fields,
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
