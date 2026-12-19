import assert from "node:assert/strict";
import { test } from "node:test";
import { machineFactsOf } from "../bin/parts.ts";
import { doctorReport } from "../machine/doctor.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import type { FakeRepository } from "./machine-gh.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";

const github = await fakeGitHubOfThisFile();

async function findingsOf(fields: Partial<FakeRepository>) {
	const world = machineWorld(github, {
		config: { repositories: ["octo/alpha"] },
		repositories: [repository("octo/alpha", fields)],
	});
	installBoth(github, "octo", ["alpha"]);
	const report = await doctorReport(machineFactsOf(world.parts), { repository: undefined, engine: false });
	const [group] = report.repositories;
	const byId = new Map((group?.findings ?? []).map((finding) => [finding.id, finding]));
	return { byId, report };
}

const shownOf = (finding: { status: string; detail: string; fix?: string } | undefined) =>
	finding === undefined ? "none" : [finding.status, finding.detail, finding.fix].filter(Boolean).join(" | ");

test("a repository that the login cannot see fails reach, names the login, and each later check is skipped", async () => {
	const world = machineWorld(github, { config: { repositories: ["octo/ghost"] } });
	const report = await doctorReport(machineFactsOf(world.parts), { repository: undefined, engine: false });
	const findings = report.repositories[0]?.findings ?? [];
	assert.equal(
		shownOf(findings[0]),
		"fail | octo cannot see octo/ghost: GitHub answers 404. | Check the name. For a private repository, give octo access to it.",
	);
	assert.deepEqual(
		findings.slice(1).map((finding) => `${finding.id} ${finding.status}`),
		[
			"issues skipped",
			"builder-installed skipped",
			"reviewer-installed skipped",
			"labels skipped",
			"rule skipped",
			"context skipped",
			"merge-method skipped",
			"secrets skipped",
			"instructions skipped",
		],
	);
	assert.equal(report.passed, false);
});

test("issues that are off fail with the link to the settings", async () => {
	const { byId, report } = await findingsOf({ hasIssues: false });
	assert.equal(
		shownOf(byId.get("issues")),
		"fail | Issues are off. Limen takes each task from an issue. | Turn on Issues under Features: https://github.com/octo/alpha/settings",
	);
	assert.equal(report.passed, false);
});

test("the labels check warns only for a missing place label, ignores the case of a label, and passes when only the labels that code creates are missing", async () => {
	const { byId } = await findingsOf({ labels: ["RUN:studio", "needs-owner"] });
	assert.equal(
		shownOf(byId.get("labels")),
		"warning | run:mac is missing, so an issue cannot ask this machine for a run with it. | limen repo add octo/alpha creates it.",
	);
	const none = await findingsOf({ labels: [] });
	assert.equal(
		shownOf(none.byId.get("labels")),
		"warning | run:studio, run:mac are missing, so an issue cannot ask this machine for a run with them. | limen repo add octo/alpha creates them.",
	);
	const placesOnly = await findingsOf({ labels: ["run:studio", "Run:Mac"] });
	assert.equal(
		shownOf(placesOnly.byId.get("labels")),
		"pass | The labels of the places of this machine exist: run:studio, run:mac.",
	);
});

test("the rule check says the rule in words with the count of listed files, and a wrong rule file is a warning with the reason of the read, and the project text fails", async () => {
	const owner = await findingsOf({ ruleFile: '{"review":"always","merge":"owner","method":"rebase"}' });
	assert.equal(
		shownOf(owner.byId.get("rule")),
		"pass | Review: always. Merge: by the owner. Method: rebase. Context: 0 listed files.",
	);
	const one = await findingsOf({ ruleFile: '{"context":["spec/vision.md"]}' });
	assert.match(shownOf(one.byId.get("rule")), / Context: 1 listed file\.$/);
	const two = await findingsOf({ ruleFile: '{"context":["spec/vision.md",".agents/styleguide.md"]}' });
	assert.match(shownOf(two.byId.get("rule")), / Context: 2 listed files\.$/);
	assert.equal(shownOf(owner.byId.get("merge-method")), "pass | The owner merges, so code needs no merge method.");
	const wrong = await findingsOf({ ruleFile: '{"merge":"always"}' });
	assert.equal(
		shownOf(wrong.byId.get("rule")),
		'warning | .github/limen.json has "always" in the field "merge", which is not one of owner, approved, ready, so code merges nothing. | Correct .github/limen.json on the default branch. Its fields are review, merge, method, context and knowledge.',
	);
	assert.deepEqual(
		wrong.report.repositories[0]?.findings.filter((each) => each.status === "fail").map((each) => each.id),
		["context"],
		"a wrong rule file fails only the check of the project text, which a run cannot build",
	);
});

test("the merge method of the rule must be allowed by the repository, and the fix names the methods it allows", async () => {
	const { byId } = await findingsOf({ mergeMethods: { squash: false, merge: true, rebase: false } });
	assert.equal(
		shownOf(byId.get("merge-method")),
		'warning | The rule merges by squash, and the repository does not allow it. | Allow squash under Pull Requests: https://github.com/octo/alpha/settings, or set "method" in the rule file to merge.',
	);
	const unknown = await findingsOf({ mergeMethods: undefined, ruleFile: '{"method":"rebase"}' });
	assert.equal(
		shownOf(unknown.byId.get("merge-method")),
		"skipped | GitHub did not show the merge methods of this repository to this login.",
	);
});

test("Actions secrets are a warning that names them and says how a run can read them; secrets that this login cannot list are skipped", async () => {
	const many = await findingsOf({ secrets: ["A", "B", "C", "D", "E", "F", "G"] });
	assert.equal(
		shownOf(many.byId.get("secrets")),
		"warning | 7 Actions secrets: A, B, C, D, E, and 2 more. The code of a run can read a repository secret through CI. | Move each one to an environment that only the default branch can use: https://github.com/octo/alpha/settings/environments",
	);
	const hidden = await findingsOf({ secrets: undefined });
	assert.equal(
		shownOf(hidden.byId.get("secrets")),
		"skipped | This login cannot list the Actions secrets of the repository.",
	);
});
