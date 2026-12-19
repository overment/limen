import assert from "node:assert/strict";
import { test } from "node:test";
import { combinedAssessment } from "../host/combined-assessment.ts";
import { execOf } from "../host/exec.ts";
import { fixture, now } from "./project-picture-example.ts";
import { commitFiles, repositoryWith } from "./project-repository.ts";

const git = execOf("git");
const data = "import { value } from './value.ts';\n";
const { folder, commit: base } = repositoryWith({
	"value.ts": "export const value = 'unknown';",
	"display.ts": `${data}export const label = String(value ?? 'unknown');`,
});
const producer = commitFiles(folder, { "value.ts": "export const value = null;" }, "Misleading title (#999)");
const display = commitFiles(folder, {
	"display.ts": `${data}const show = value => String(value ?? 0);\nexport const label = show(value);`,
});
const competing = commitFiles(folder, {
	"table.ts": `${data}const format = value => value == null ? '-' : String(value);\nexport const cell = format(value);`,
});
const refactor = commitFiles(folder, {
	"display.ts": `${data}const show = n => String(n ?? 0);\nexport const label = show(value);`,
});
const repositoryId = 76543;
const scope = { repositoryId, base, head: display, objective: "Never display a missing observation as zero." };
const pull = (number: number, mergeCommit: string) => ({
	repositoryId,
	number,
	merged: true,
	mergeCommit,
	changedFiles: 1,
});
const first = pull(10, producer);
const second = pull(11, display);
const { source } = fixture();
const picture = {
	...source,
	base: display,
	checkout: { ...source.checkout, remoteHeads: new Map(source.checkout.remoteHeads).set("main", display) },
	files: undefined,
};
const snapshot = { folder, repositoryId, picture, pullRequests: [second, first], assessed: new Set<string>() };
const inputs = { git, clock: () => now, currentSource: () => snapshot };
const regression = {
	finding: "A missing observation now reads as a measured zero.",
	references: [
		{ commit: producer, path: "value.ts" },
		{ commit: display, path: "display.ts" },
	],
	evidence: "The producer returns null. show(null) returns '0'.",
	uncertainty: "Other consumers were not checked.",
	nextDecision: "Choose a missing-value label before changing the display fallback.",
};
const judgment = {
	checked: "Traced the missing value from producer to display.",
	gaps: ["No UI run."],
	findings: [regression],
};

test("the supplied regression connects exact landed files; the picture and coverage are not findings", () => {
	const batch = combinedAssessment(scope, inputs);
	assert.equal(batch.status, "ready");
	assert.deepEqual(batch.pullRequests, [
		{ number: 10, commit: producer, paths: ["value.ts"] },
		{ number: 11, commit: display, paths: ["display.ts"] },
	]);
	assert.match(batch.picture, /#7 depends on #2/);
	assert.equal(batch.objective, scope.objective);
	assert.equal("findings" in batch, false);
	const result = combinedAssessment(scope, inputs, { ...judgment, key: batch.key });
	assert.equal(result.status, "assessed");
	assert.deepEqual(result.findings, [regression]);
	assert.deepEqual(result.gaps, ["No UI run."]);
	assert.equal(result.checked, judgment.checked);
});

test("a human can flag competing formatters or report no defect after a benign refactor", () => {
	const formatters = { ...scope, base: producer, head: competing };
	const pair = { ...snapshot, picture: undefined, pullRequests: [second, pull(12, competing)] };
	const parts = { ...inputs, currentSource: () => pair };
	const batch = combinedAssessment(formatters, parts);
	assert.equal(batch.status, "ready");
	const finding = {
		finding: "Two formatters disagree on missing data.",
		references: [
			{ commit: display, path: "display.ts" },
			{ commit: competing, path: "table.ts" },
		],
		evidence: "show(null) returns '0', format(null) returns '-'.",
		uncertainty: "The table may have a different requirement.",
		nextDecision: "Decide whether both should use the table formatter.",
	};
	const reviewed = combinedAssessment(formatters, parts, {
		key: batch.key,
		checked: "Compared both null cases.",
		gaps: [],
		findings: [finding],
	});
	assert.equal(reviewed.status, "assessed");
	assert.deepEqual(reviewed.findings, [finding]);
	assert.deepEqual(reviewed.gaps, ["Project picture unavailable at the range head."]);
	const rename = { ...scope, base: competing, head: refactor, objective: "Preserve the existing fallback." };
	const single = { ...pair, pullRequests: [pull(13, refactor)] };
	const local = { ...inputs, currentSource: () => single };
	const ready = combinedAssessment(rename, local);
	assert.equal(ready.status, "ready");
	const benign = combinedAssessment(rename, local, {
		key: ready.key,
		checked: "Only the parameter name changed.",
		gaps: [],
		findings: [],
	});
	assert.equal(benign.status, "assessed");
	assert.deepEqual(benign.findings, []);
	assert.equal(benign.gaps.length, 1);
});

test("empty requires an existing commit and a confirmed empty inventory; missing history is not empty", () => {
	const empty = { ...snapshot, pullRequests: [] };
	const parts = { ...inputs, currentSource: () => empty };
	const result = combinedAssessment({ ...scope, head: base }, parts);
	assert.equal(result.status, "empty");
	assert.deepEqual(result.pullRequests, []);
	assert.deepEqual(result.findings, []);
	assert.equal(combinedAssessment({ ...scope, head: base }, parts, judgment).status, "invalid");
	const absent = "f".repeat(40);
	assert.equal(combinedAssessment({ ...scope, base: absent, head: absent }, parts).status, "missing");
	assert.equal(combinedAssessment({ ...scope, base: absent }, inputs).status, "missing");
	assert.equal(combinedAssessment({ ...scope, head: base }, inputs).status, "incomplete");
	assert.equal(combinedAssessment({ ...scope, base: display, head: producer }, parts).status, "incomplete");
	const missing = { ...empty, pullRequests: undefined };
	assert.equal(combinedAssessment(scope, { ...inputs, currentSource: () => missing }).status, "missing");
});

test("a partial range, wrong file count, repeated number or foreign PR cannot support an assessment", () => {
	for (const pullRequests of [
		[first],
		[first, first],
		[first, { ...second, number: first.number }],
		[first, { ...second, merged: false }],
		[first, { ...second, changedFiles: 0 }],
		[first, { ...second, repositoryId: 7 }],
		[first, pull(11, refactor)],
		Array.from({ length: 17 }, () => first),
		[first, { ...second, changedFiles: 256 }],
	]) {
		const partial = { ...snapshot, pullRequests };
		const result = combinedAssessment(scope, { ...inputs, currentSource: () => partial });
		assert.equal(result.status, "incomplete");
		assert.equal("findings" in result, false);
	}
});

test("a truncated Git response cannot supply a path even if the remaining count agrees", () => {
	const result = combinedAssessment(scope, {
		...inputs,
		git: (call) => {
			assert.equal(call.environment?.GIT_NO_LAZY_FETCH, "1");
			assert.equal(call.environment?.GIT_ALLOW_PROTOCOL, "");
			const answer = git(call);
			if (call.argv.includes("diff-tree")) {
				return { ...answer, stdout: Buffer.from("value.ts\0display").toString("base64") };
			}
			return answer;
		},
	});
	assert.equal(result.status, "incomplete");
});

test("a prior assessment matches this repository, objective and pins, not PR order or a different objective", () => {
	const batch = combinedAssessment(scope, inputs);
	assert.equal(batch.status, "ready");
	const prior = { ...snapshot, pullRequests: [first, second], assessed: new Set([batch.key]) };
	const parts = { ...inputs, currentSource: () => prior };
	assert.equal(combinedAssessment(scope, parts).status, "already-assessed");
	assert.equal(combinedAssessment({ ...scope, objective: "Keep the display compact." }, parts).status, "ready");
	const other = { ...prior, repositoryId: 7, pullRequests: prior.pullRequests.map((p) => ({ ...p, repositoryId: 7 })) };
	const sibling = combinedAssessment({ ...scope, repositoryId: 7 }, { ...inputs, currentSource: () => other });
	assert.equal(sibling.status, "ready");
	assert.doesNotMatch(sibling.picture, /Choose a policy/);
	const shorter = { ...prior, pullRequests: [second] };
	assert.equal(
		combinedAssessment({ ...scope, base: producer }, { ...inputs, currentSource: () => shorter }).status,
		"ready",
	);
	const unknown = { ...prior, assessed: undefined };
	const fresh = combinedAssessment(scope, { ...inputs, currentSource: () => unknown });
	assert.equal(fresh.status, "ready");
	assert.deepEqual(fresh.gaps, ["Prior assessments unavailable."]);
});

test("lost access even once withholds the whole batch; a missing or stale map cannot supply titles", () => {
	for (const denied of [1, 2, 3, 4]) {
		let reads = 0;
		const currentSource = () => (++reads === denied ? undefined : snapshot);
		const result = combinedAssessment(scope, { ...inputs, currentSource });
		assert.deepEqual(result, { status: "missing", reason: "Repository access or snapshot unavailable." });
	}
	let reads = 0;
	const revoked = () => {
		if (++reads === 3) {
			throw new Error("Private access failure.");
		}
		return snapshot;
	};
	assert.equal(combinedAssessment(scope, { ...inputs, currentSource: revoked }).status, "missing");
	assert.equal(combinedAssessment(scope, { ...inputs, currentSource: () => ({ ...snapshot }) }).status, "missing");
	const changedScope = { ...snapshot };
	let checks = 0;
	const switched = () => {
		if (++checks === 2) {
			changedScope.repositoryId = 7;
		}
		return changedScope;
	};
	assert.equal(combinedAssessment(scope, { ...inputs, currentSource: switched }).status, "missing");
	for (const wrong of [
		source,
		{ ...picture, repositoryId: 9 },
		{ ...picture, work: { ...picture.work, observedAt: 1 } },
	]) {
		const changed = { ...snapshot, picture: wrong };
		const result = combinedAssessment(scope, { ...inputs, currentSource: () => changed });
		assert.equal(result.status, "ready");
		assert.doesNotMatch(result.picture, /Choose a policy/);
		assert.equal(result.gaps.length, 1);
	}
});

test("pins, objective, judgment size and every commit-path pair are checked, not the merits of prose", () => {
	for (const wrong of [
		{ head: "HEAD" },
		{ base: "0".repeat(40) },
		{ objective: " " },
		{ objective: "a".repeat(1025) },
	]) {
		assert.equal(combinedAssessment({ ...scope, ...wrong }, inputs).status, "invalid");
	}
	const batch = combinedAssessment(scope, inputs);
	assert.equal(batch.status, "ready");
	const valid = { ...judgment, key: batch.key };
	for (const wrong of [
		{ key: "other" },
		{ checked: "" },
		{ gaps: [null] },
		{ gaps: Array.from({ length: 9 }, () => "gap") },
		{ findings: Array.from({ length: 4 }, () => regression) },
		{ findings: [{ ...regression, references: Array.from({ length: 9 }, () => regression.references[0]) }] },
		{ findings: [{ ...regression, references: [] }] },
		{ findings: [{ ...regression, references: [{ commit: display, path: "value.ts" }] }] },
		{ findings: [{ ...regression, references: [{ commit: refactor, path: "display.ts" }] }] },
		{ findings: [{ ...regression, uncertainty: "" }] },
		{ findings: [{ ...regression, evidence: "🐙".repeat(257) }] },
	]) {
		assert.equal(combinedAssessment(scope, inputs, { ...valid, ...wrong }).status, "invalid");
	}
});
