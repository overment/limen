import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { branchName, NEEDS_OWNER_LABEL, REVIEW_LABEL } from "../github/names.ts";
import { WAKE_WORKFLOW } from "./repository-wake-script.ts";
import { readYamlSubset, type Yaml } from "./yaml-subset.ts";

const RUNNING_LABEL_OF_AN_OLDER_LIMEN = "state:running";

const workflow = readYamlSubset(readFileSync(WAKE_WORKFLOW, "utf8"));

const expression = (inner: string) => `\${{ ${inner} }}`;
const isAList = (value: Yaml): value is readonly Yaml[] => Array.isArray(value);

function at(value: Yaml | undefined, ...path: (string | number)[]): Yaml | undefined {
	let here = value;
	for (const step of path) {
		if (typeof here === "string" || here === undefined) {
			return undefined;
		}
		here = isAList(here) ? here[Number(step)] : here[String(step)];
	}
	return here;
}

const job = at(workflow, "jobs", "wake");
const condition = String(at(job, "if"));

function startsWithAsGitHubDoes(text: unknown, start: unknown): boolean {
	return String(text ?? "")
		.toLowerCase()
		.startsWith(String(start ?? "").toLowerCase());
}

function conditionAsScript(expression: string): string {
	return expression
		.replace(/'([^']*)'/g, (_, text: string) => JSON.stringify(text))
		.replaceAll("==", "===")
		.replace(/\bgithub(\.[a-z_]+)+/g, (path) => path.replaceAll(".", "?."));
}

function jobStarts(github: object): boolean {
	const evaluate = new Function("github", "startsWith", `return ${conditionAsScript(condition)};`);
	const result: unknown = evaluate(github, startsWithAsGitHubDoes);
	return result === true;
}

const repository = "acme/shop";
const metadata = { visibility: "private", private: true };
const issues = (action: string, label: string) => ({
	event_name: "issues",
	repository,
	event: { repository: metadata, action, label: { name: label } },
});
const merged = (change: { merged?: boolean; ref?: string; from?: string } = {}) => ({
	event_name: "pull_request_target",
	repository,
	event: {
		repository: metadata,
		action: "closed",
		pull_request: {
			merged: change.merged ?? true,
			head: { ref: change.ref ?? branchName(7), repo: { full_name: change.from ?? repository } },
		},
	},
});

test("the workflow is valid YAML with the events, the permissions and the environment of the wake", () => {
	assert.deepEqual(at(workflow, "on"), {
		issues: { types: ["labeled"] },
		pull_request_target: { types: ["closed"] },
	});
	assert.deepEqual(Object.keys(at(workflow, "jobs") ?? {}), ["wake"]);
	assert.deepEqual(at(job, "permissions"), { contents: "read", issues: "read", "pull-requests": "read" });
	assert.equal(at(job, "environment"), "limen-wake");
	assert.equal(at(job, "runs-on"), "ubuntu-latest");
	assert.equal(at(workflow, "permissions"), undefined);
});

test("the job checks out the default branch and runs the script with the secrets of the author of the issue and of everybody", () => {
	assert.equal(at(job, "steps", 0, "uses"), "actions/checkout@v5");
	assert.equal(at(job, "steps", 0, "with", "ref"), expression("github.event.repository.default_branch"));
	assert.equal(at(job, "steps", 0, "with", "persist-credentials"), "false");
	assert.equal(at(job, "steps", 1, "id"), "author");
	assert.equal(at(job, "steps", 1, "run"), "node .github/limen-wake.mjs author");
	assert.deepEqual(at(job, "steps", 1, "env"), { GITHUB_TOKEN: expression("github.token") });
	assert.equal(at(job, "steps", 2, "run"), "node .github/limen-wake.mjs");
	const secretOfTheAuthor = (name: string) => expression(`secrets[format('${name}_{0}', steps.author.outputs.id)]`);
	assert.deepEqual(at(job, "steps", 2, "env"), {
		GITHUB_TOKEN: expression("github.token"),
		LIMEN_WAKE_AUTHOR: expression("steps.author.outputs.id"),
		LIMEN_WAKE_AUTHOR_URL: secretOfTheAuthor("LIMEN_WAKE_URL"),
		LIMEN_WAKE_AUTHOR_AUTH: secretOfTheAuthor("LIMEN_WAKE_AUTH"),
		LIMEN_WAKE_URL: expression("secrets.LIMEN_WAKE_URL"),
		LIMEN_WAKE_AUTH: expression("secrets.LIMEN_WAKE_AUTH"),
	});
	assert.equal(at(job, "steps", 3), undefined);
});

test("the job starts only for the label needs-owner added, and for a merged branch of a run", () => {
	assert.deepEqual(
		[...condition.matchAll(/label\.name == '([^']*)'/g)].map(([, label]) => label),
		[NEEDS_OWNER_LABEL],
	);
	assert.ok(!condition.includes(RUNNING_LABEL_OF_AN_OLDER_LIMEN) && !condition.includes("unlabeled"));
	assert.ok(condition.includes(`'${branchName(7).replace(/\d+$/, "")}'`));
	const starts = [issues("labeled", NEEDS_OWNER_LABEL), merged()];
	const startsNot = [
		...starts.flatMap((job) =>
			[undefined, { private: true }, { visibility: "public", private: false }].map((repository) => ({
				...job,
				event: { ...job.event, repository },
			})),
		),
		issues("labeled", "bug"),
		issues("labeled", "state:answered"),
		issues("labeled", "state:approved"),
		issues("labeled", REVIEW_LABEL),
		issues("unlabeled", NEEDS_OWNER_LABEL),
		issues("labeled", RUNNING_LABEL_OF_AN_OLDER_LIMEN),
		issues("unlabeled", RUNNING_LABEL_OF_AN_OLDER_LIMEN),
		merged({ merged: false }),
		merged({ ref: "feature/cart" }),
		merged({ from: "stranger/shop" }),
		{ event_name: "push", repository, event: {} },
	];
	assert.deepEqual(
		starts.map(jobStarts),
		starts.map(() => true),
	);
	assert.deepEqual(
		startsNot.map(jobStarts),
		startsNot.map(() => false),
	);
});

test("the YAML reader of the test refuses what it does not read", () => {
	const outside = ["a: |\n  b", "a:\n\tb: c", "a: b: c", 'a: "b"', "a: b\na: c", "a: b # c", "- a\nb: c", "a:"];
	for (const text of outside) {
		assert.throws(() => readYamlSubset(text), Error, text);
	}
	assert.deepEqual(readYamlSubset("a:\n  - b: 'it''s'\n    c: [d, e]\n  - f\ng: >-\n  h\n  i"), {
		a: [{ b: "it's", c: ["d", "e"] }, "f"],
		g: "h i",
	});
});
