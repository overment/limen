import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { branchName, NEEDS_OWNER_LABEL, REVIEW_LABEL } from "../github/names.ts";
import { WAKE_WORKFLOW } from "./repository-wake-script.ts";
import { readYamlSubset, type Yaml } from "./yaml-subset.ts";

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

const job = (name: string) => at(workflow, "jobs", name);
const conditionOf = (name: string) => String(at(job(name), "if"));

const lower = (value: unknown) => String(value ?? "").toLowerCase();
const HELPERS = {
	startsWith: (text: unknown, start: unknown) => lower(text).startsWith(lower(start)),
	contains: (text: unknown, part: unknown) => lower(text).includes(lower(part)),
};

function conditionAsScript(expression: string): string {
	return expression
		.replace(/'([^']*)'/g, (_, text: string) => JSON.stringify(text))
		.replaceAll("==", "===")
		.replace(/\bgithub(\.[a-z_]+)+/g, (path) => path.replaceAll(".", "?."));
}

function starts(name: string, github: object): boolean {
	const { startsWith, contains } = HELPERS;
	const evaluate = new Function("github", "startsWith", "contains", `return ${conditionAsScript(conditionOf(name))};`);
	const result: unknown = evaluate(github, startsWith, contains);
	return result === true;
}

const repository = "acme/shop";
const metadata = { visibility: "private", private: true };
const on = (event_name: string, action: string, event: object = {}) => ({
	event_name,
	repository,
	event: { repository: metadata, action, ...event },
});
const labeled = (label: string) => on("issues", "labeled", { label: { name: label }, issue: { body: "@ann" } });
const text = (body: string | null, type = "User") => ({ issue: { body, user: { type } } });
const saidBy = (type: string, body: string) => ({ comment: { user: { type }, body } });
const pull = (change: { merged?: boolean; ref?: string; from?: string; body?: string; type?: string } = {}) => ({
	pull_request: {
		merged: change.merged ?? true,
		body: change.body ?? "",
		user: { type: change.type ?? "User" },
		head: { ref: change.ref ?? branchName(7), repo: { full_name: change.from ?? repository } },
	},
});
const APPROVAL = '<!-- limen-run {"role":"reviewer","outcome":"approve"} -->';
const READS_ONLY = { contents: "read", issues: "read", "pull-requests": "read" };

test("the workflow has the events and three jobs, and each job has only the access that it needs", () => {
	assert.deepEqual(at(workflow, "on"), {
		issues: { types: ["opened", "edited", "assigned", "labeled"] },
		issue_comment: { types: ["created", "edited"] },
		pull_request_target: { types: ["opened", "edited", "assigned", "review_requested", "closed"] },
		pull_request_review: { types: ["submitted"] },
		schedule: [{ cron: "23 */4 * * *" }],
		workflow_dispatch: {
			inputs: { pull: { required: "true", type: "string" }, review: { required: "true", type: "string" } },
		},
	});
	assert.deepEqual(Object.keys(at(workflow, "jobs") ?? {}), ["review", "find", "send"]);
	assert.equal(at(workflow, "permissions"), undefined);
	assert.deepEqual(at(job("review"), "permissions"), { actions: "write" });
	assert.deepEqual(at(job("find"), "permissions"), READS_ONLY);
	assert.deepEqual(at(job("send"), "permissions"), { contents: "read" });
	assert.deepEqual(
		["review", "find", "send"].map((name) => at(job(name), "environment")),
		[undefined, undefined, "limen-wake"],
	);
	const source = readFileSync(WAKE_WORKFLOW, "utf8");
	assert.ok(source.indexOf("secrets") > source.indexOf("\n  send:\n"), "only the job that sends names a secret");
	assert.ok(!source.includes("toJSON(secrets)"));
});

test("no text of a person is part of a command: each value of an event comes through the environment", () => {
	for (const name of ["review", "find", "send"]) {
		const steps = at(job(name), "steps");
		for (const step of isAList(steps ?? "") ? (steps as readonly Yaml[]) : []) {
			assert.doesNotMatch(String(at(step, "run") ?? ""), /\$\{\{/, name);
		}
	}
	assert.equal(
		at(job("review"), "steps", 0, "run"),
		'gh workflow run limen-wake.yml -R "$REPOSITORY" --ref "$BRANCH" -f pull="$PULL" -f review="$REVIEW"',
	);
});

test("the jobs run the script of the default branch, and the job of a person gets the secrets of that person and of everybody", () => {
	for (const name of ["find", "send"]) {
		assert.equal(at(job(name), "steps", 0, "uses"), "actions/checkout@v5");
		assert.deepEqual(at(job(name), "steps", 0, "with"), {
			ref: expression("github.event.repository.default_branch"),
			"persist-credentials": "false",
			"sparse-checkout": ".github",
		});
		assert.equal(at(job(name), "steps", 1, "run"), `node .github/limen-wake.mjs ${name}`);
		assert.equal(at(job(name), "steps", 2), undefined);
	}
	assert.deepEqual(at(job("find"), "steps", 1, "env"), { GITHUB_TOKEN: expression("github.token") });
	assert.deepEqual(at(job("find"), "outputs"), { wakes: expression("steps.find.outputs.wakes") });
	assert.deepEqual(at(job("send"), "strategy"), {
		"fail-fast": "false",
		matrix: { wake: expression("fromJSON(needs.find.outputs.wakes)") },
	});
	const ofThePerson = (name: string) => expression(`secrets[format('${name}_{0}', matrix.wake.to)]`);
	assert.deepEqual(at(job("send"), "steps", 1, "env"), {
		LIMEN_WAKE: expression("toJSON(matrix.wake)"),
		LIMEN_WAKE_URL: expression("secrets.LIMEN_WAKE_URL"),
		LIMEN_WAKE_AUTH: expression("secrets.LIMEN_WAKE_AUTH"),
		LIMEN_WAKE_PERSON_URL: ofThePerson("LIMEN_WAKE_URL"),
		LIMEN_WAKE_PERSON_AUTH: ofThePerson("LIMEN_WAKE_AUTH"),
	});
	assert.equal(conditionOf("send"), "needs.find.outputs.wakes != '' && needs.find.outputs.wakes != '[]'");
});

test("a job starts only for an event that can wake somebody, so the progress of Limen costs no runner", () => {
	const yes = [
		labeled(NEEDS_OWNER_LABEL),
		on("issues", "assigned", text(null)),
		on("issues", "opened", text("For @ann")),
		on("issues", "edited", text("For @ann")),
		on("issue_comment", "created", saidBy("User", "Hello")),
		on("issue_comment", "edited", saidBy("User", "Hello @ann")),
		on("issue_comment", "created", saidBy("Bot", APPROVAL)),
		on("pull_request_target", "closed", pull()),
		on("pull_request_target", "assigned", pull({ merged: false })),
		on("pull_request_target", "review_requested", pull({ merged: false })),
		on("pull_request_target", "opened", pull({ body: "@ann" })),
	];
	const no = [
		...yes.flatMap((each) =>
			[undefined, { private: true }, { visibility: "public", private: false }].map((other) => ({
				...each,
				event: { ...each.event, repository: other },
			})),
		),
		labeled("bug"),
		labeled(REVIEW_LABEL),
		on("issues", "opened", text("For @ann", "Bot")),
		on("issues", "opened", text("Plain")),
		on("issues", "opened", text(null)),
		on("issue_comment", "edited", saidBy("User", "Hello")),
		on("issue_comment", "created", saidBy("Bot", "Ready @ann")),
		on("issue_comment", "edited", saidBy("Bot", APPROVAL)),
		on("pull_request_target", "closed", pull({ merged: false })),
		on("pull_request_target", "closed", pull({ ref: "feature" })),
		on("pull_request_target", "closed", pull({ from: "stranger/shop" })),
		on("pull_request_target", "opened", pull({ body: "@ann", type: "Bot" })),
		on("pull_request_review", "submitted"),
		on("push", ""),
	];
	for (const each of yes) {
		assert.equal(starts("find", each), true, JSON.stringify(each));
	}
	for (const each of no) {
		assert.equal(starts("find", each), false, JSON.stringify(each));
	}
	assert.ok(starts("find", { event_name: "schedule" }) && starts("find", { event_name: "workflow_dispatch" }));
	const review = (type: string, from = repository) =>
		on("pull_request_review", "submitted", { review: { user: { type } }, ...pull({ from }) });
	assert.deepEqual(
		[review("User"), review("Bot"), review("User", "stranger/shop"), labeled(NEEDS_OWNER_LABEL)].map((each) =>
			starts("review", each),
		),
		[true, false, false, false],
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
