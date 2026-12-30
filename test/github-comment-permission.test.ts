import assert from "node:assert/strict";
import { test } from "node:test";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import { collaboratorsLookedUpOnce, readComments } from "../github/comments.ts";
import { originLine } from "../github/origin.ts";
import { commentInputs } from "../github/read.ts";
import type { Permission } from "../github/triggers.ts";
import { BUILDER_OF_THE_WORLDS, type FakeUser, fakeGitHub, markLine, secondsOnly } from "./fake-gh.ts";

const REPOSITORY = "an-organization/demo";
const ISSUE = 28;
const ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE"];
const START = Date.parse("2026-12-06T08:00:00Z");
const at = (minutes: number) => secondsOnly(START + minutes * 60_000);
const WRITER = BUILDER_OF_THE_WORLDS;
const ORIGIN = originLine({ run: "demo-28-builder-1", machine: "m", sandbox: "none", role: "builder", model: "x" });
const QUESTION = `**Blocked:** the last 2 runs of the newest request died\n\n${LINE_OF_A_QUESTION_TO_THE_OWNER}\n\n---\n${ORIGIN}`;

function organizationIssue(permissions: Readonly<Record<string, Permission>>) {
	const github = fakeGitHub(REPOSITORY, "no-git-is-read");
	github.addIssue({ number: ISSUE, labels: ["run:mac"], created_at: at(0) });
	github.permissions.clear();
	for (const [login, permission] of Object.entries(permissions)) {
		github.permissions.set(login, permission);
	}
	let minute = 0;
	const say = (body: string, user: FakeUser, association: string) => {
		minute += 1;
		github.addComment(ISSUE, body, { user, author_association: association, created_at: at(minute) });
	};
	const inputs = () =>
		commentInputs(github.exec, REPOSITORY, readComments(github.exec, REPOSITORY, ISSUE), WRITER.login);
	const lookups = () =>
		github.calls.flatMap((call) => {
			const login = /\/collaborators\/([^/]+)\/permission$/.exec(call.argv.at(-1) ?? "")?.[1];
			return login === undefined ? [] : [login];
		});
	return { say, inputs, lookups };
}

const person = (login: string): FakeUser => ({ login, type: "User" });

test("a comment of a login with admin permission is an input with any association, also CONTRIBUTOR and NONE: a comment, a request with @limen, and an answer after a question of code", () => {
	const issue = organizationIssue({ octo: "admin" });
	issue.say("Use blue.", person("octo"), "CONTRIBUTOR");
	issue.say("@limen build it", person("octo"), "NONE");
	issue.say(QUESTION, WRITER, "NONE");
	issue.say("Go on with blue.", person("octo"), "CONTRIBUTOR");
	issue.say("@limen go on", person("octo"), "NONE");
	assert.deepEqual(
		issue.inputs().inputs.map((input) => input.kind),
		["comment", "request", "answer", "answer"],
	);
	assert.deepEqual(issue.lookups(), ["octo"]);
});

test("a comment of a login whose permission is triage, read or none is no input, with each association", () => {
	const issue = organizationIssue({ tess: "triage", rita: "read" });
	for (const association of ASSOCIATIONS) {
		for (const login of ["tess", "rita", "nobody"]) {
			issue.say("@limen do it", person(login), association);
			issue.say("Use red.", person(login), association);
		}
	}
	assert.deepEqual(issue.inputs().inputs, []);
	assert.deepEqual(issue.lookups(), ["tess", "rita", "nobody"]);
});

test("one pass looks up each login that comments once, and a bot or text that code wrote costs no lookup", () => {
	const issue = organizationIssue({ octo: "admin", maya: "write", "helper[bot]": "admin" });
	for (const association of ASSOCIATIONS) {
		issue.say("@limen do it", { login: "helper[bot]", type: "Bot" }, association);
		issue.say(`A note.\n\n---\n${ORIGIN}`, person("ghost"), association);
		issue.say(
			markLine({ ...MARK, run: `demo-28-builder-${ASSOCIATIONS.indexOf(association) + 1}` }),
			person("marker"),
			association,
		);
		issue.say("Use blue.", person("octo"), association);
		issue.say("Use green.", person("maya"), association);
	}
	issue.say(QUESTION, WRITER, "NONE");
	assert.equal(issue.inputs().inputs.length, 2 * ASSOCIATIONS.length);
	assert.deepEqual(issue.lookups(), ["octo", "maya"]);
});

const MARK = {
	run: "demo-28-builder-1",
	role: "builder",
	machine: "m",
	state: "ended",
	outcome: "died",
	sawUpTo: START,
	lastSeen: START,
	endedAt: START,
} as const;

test("a comment that starts with a mention of a person who can read the repository is for that person: no input and no answer to a question", () => {
	const issue = organizationIssue({ octo: "admin", "ann-k": "read" });
	issue.say(QUESTION, WRITER, "NONE");
	issue.say("@ann-k which one do you prefer?", person("octo"), "NONE");
	issue.say("  @Ann-K, and the price?", person("octo"), "NONE");
	assert.deepEqual(issue.inputs().inputs, []);
	issue.say("Ann prefers blue, @ann-k said so.", person("octo"), "NONE");
	assert.deepEqual(
		issue.inputs().inputs.map((input) => input.kind),
		["answer"],
	);
});

test("a comment to a person still starts a run with a line for Limen, and a word that is no person here changes nothing", () => {
	const issue = organizationIssue({ octo: "admin", ann: "write" });
	for (const [body, kind] of [
		["@ann see below.\n@limen build it", "request"],
		["@limen-builder-demo yes, blue", "request"],
		["@types/node is missing", "comment"],
		["@media rules are wrong", "comment"],
		["@ann/tools is a package", "comment"],
	] as const) {
		issue.say(body, person("octo"), "NONE");
		assert.equal(issue.inputs().inputs.at(-1)?.kind, kind, body);
	}
	assert.equal(issue.inputs().inputs.length, 5);
});

test("a lookup of a mentioned name that GitHub does not know is no person, and another failure stops the read", () => {
	const answering = (stderr: string) =>
		collaboratorsLookedUpOnce(() => ({ status: 1, stdout: "", stderr }), REPOSITORY);
	assert.equal(answering("gh: Not Found (HTTP 404)")("nobody"), false);
	assert.throws(() => answering("gh: Server Error (HTTP 502)")("ann"), /the lookup of a mentioned person failed/);
});
