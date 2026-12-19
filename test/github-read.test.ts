import assert from "node:assert/strict";
import { test } from "node:test";
import { readIssue } from "../github/read.ts";
import type { MarkLine as RunMark } from "../github/run-mark.ts";
import { markLine, OWNER, secondsOnly } from "./fake-gh.ts";
import { hostWorld, REPOSITORY } from "./host-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const ISSUE_TIME = Date.parse("2026-11-21T10:00:00Z");
const at = (minutes: number) => secondsOnly(ISSUE_TIME + minutes * 60_000);
const mark = (attempt: number, fields: Partial<RunMark> = {}): RunMark => ({
	run: `alpha-7-builder-${attempt}`,
	role: "builder",
	machine: "studio",
	state: "ended",
	outcome: "died",
	sawUpTo: ISSUE_TIME,
	lastSeen: ISSUE_TIME,
	endedAt: ISSUE_TIME,
	...fields,
});
const ORIGIN_LINE = "Run alpha-7-builder-1 · studio · none · builder · claude-opus-5-5 high";

function worldWithIssue(labels: string[]) {
	const world = hostWorld();
	world.github.addIssue({ number: 7, title: "Keep the draft", body: "The draft stays.", labels, created_at: at(0) });
	return world;
}

test(
	"an issue with a run label is one request at its creation time, and its labels give the place, the role and needs-owner",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = worldWithIssue(["run:mac", "role:builder", "needs-owner", "bug"]);
		const read = readIssue(github.exec, REPOSITORY, 7, OWNER.login);
		assert.deepEqual(read.view, {
			number: 7,
			open: true,
			place: "mac",
			role: "builder",
			needsOwner: true,
			inputs: [{ id: "issue", kind: "request", at: ISSUE_TIME }],
			runs: [],
		});
		assert.deepEqual(read.issue.labels, ["run:mac", "role:builder", "needs-owner", "bug"]);
		assert.equal(read.issue.title, "Keep the draft");
	},
);

test(
	"an issue with no run label is no request, and a closed issue reads as not open",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = worldWithIssue(["bug"]);
		const issue = github.issues.get(7);
		assert.ok(issue);
		issue.state = "closed";
		const read = readIssue(github.exec, REPOSITORY, 7, OWNER.login);
		assert.deepEqual([read.view.open, read.view.place, read.view.inputs], [false, undefined, []]);
	},
);

test(
	"each run mark is a run in attempt order, with the id of its comment, and a comment with a mark is never an input",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = worldWithIssue(["run:mac"]);
		const second = github.addComment(7, markLine(mark(2, { outcome: "died" })));
		const first = github.addComment(7, markLine(mark(1)));
		github.addComment(7, '<!-- limen-run {"run":"broken"} -->\nnot a mark, and plain text from the owner');
		const read = readIssue(github.exec, REPOSITORY, 7, OWNER.login);
		assert.deepEqual(
			read.view.runs.map((run) => [run.run, run.attempt, run.outcome]),
			[
				["alpha-7-builder-1", 1, "died"],
				["alpha-7-builder-2", 2, "died"],
			],
		);
		assert.deepEqual(
			read.marks.map((known) => known.commentId),
			[first.id, second.id],
		);
		assert.deepEqual(
			read.view.inputs.map((input) => input.kind),
			["request", "comment"],
		);
	},
);

test(
	"a comment whose last line is an origin line is not an input, whoever wrote it",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = worldWithIssue(["run:mac"]);
		github.addComment(7, `A pull request is open.\n\n---\n${ORIGIN_LINE}`);
		github.addComment(7, `${ORIGIN_LINE}\n\nThe owner quotes an origin line and asks a question.`, {
			created_at: at(2),
		});
		const read = readIssue(github.exec, REPOSITORY, 7, OWNER.login);
		assert.deepEqual(
			read.view.inputs.map((input) => [input.kind, input.at]),
			[
				["request", ISSUE_TIME],
				["comment", ISSUE_TIME + 120_000],
			],
		);
	},
);

test(
	"a comment from a Bot account is not an input and costs no lookup; a person with no write access is not an input, whatever the association",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = worldWithIssue(["run:mac"]);
		github.addComment(7, "@limen do it", { user: { login: "helper[bot]", type: "Bot" }, author_association: "MEMBER" });
		github.addComment(7, "@limen do it", { user: { login: "stranger", type: "User" }, author_association: "NONE" });
		github.addComment(7, "@limen do it", { user: { login: "fan", type: "User" }, author_association: "CONTRIBUTOR" });
		const read = readIssue(github.exec, REPOSITORY, 7, OWNER.login);
		assert.deepEqual(read.view.inputs.length, 1);
		const lookups = github.calls.filter((call) => call.argv.some((part) => part.includes("/permission")));
		assert.deepEqual(
			lookups.map((call) => call.argv[1]),
			[`repos/${REPOSITORY}/collaborators/stranger/permission`, `repos/${REPOSITORY}/collaborators/fan/permission`],
		);
	},
);

test(
	"a collaborator needs admin, maintain or write permission, and each login is looked up once for each read",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = worldWithIssue(["run:mac"]);
		const reader = { login: "reader", type: "User" } as const;
		const writer = { login: "writer", type: "User" } as const;
		github.permissions.set("reader", "read");
		github.permissions.set("writer", "write");
		github.addComment(7, "@limen please", { user: reader, author_association: "COLLABORATOR" });
		github.addComment(7, "Use the old API.", { user: writer, author_association: "COLLABORATOR", created_at: at(3) });
		github.addComment(7, "@limen go", { user: writer, author_association: "COLLABORATOR", created_at: at(4) });
		const read = readIssue(github.exec, REPOSITORY, 7, OWNER.login);
		assert.deepEqual(
			read.view.inputs.map((input) => input.kind),
			["request", "comment", "request"],
		);
		const lookups = github.calls.filter((call) => call.argv.some((part) => part.includes("/permission")));
		assert.deepEqual(
			lookups.map((call) => call.argv[1]),
			[`repos/${REPOSITORY}/collaborators/reader/permission`, `repos/${REPOSITORY}/collaborators/writer/permission`],
		);
		const [, comment] = read.view.inputs;
		assert.deepEqual(comment && read.texts.get(comment.id), {
			id: comment?.id,
			author: "writer",
			at: ISSUE_TIME + 180_000,
			body: "Use the old API.",
		});
	},
);

test("the inputs are in time order, whatever the order of the comments", TEST_THAT_STARTS_PROCESSES, () => {
	const { github } = worldWithIssue(["run:mac"]);
	github.addComment(7, "later", { created_at: at(9) });
	github.addComment(7, "earlier", { created_at: at(5) });
	const read = readIssue(github.exec, REPOSITORY, 7, OWNER.login);
	assert.deepEqual(
		read.view.inputs.map((input) => read.texts.get(input.id)?.body),
		["", "earlier", "later"],
	);
});

test("a failed read stops with the reason and guesses nothing", TEST_THAT_STARTS_PROCESSES, () => {
	const { github } = worldWithIssue(["run:mac"]);
	github.failWhen = (argv) => (argv.includes("--paginate") ? "HTTP 502: Bad Gateway" : undefined);
	assert.throws(
		() => readIssue(github.exec, REPOSITORY, 7, OWNER.login),
		/the comment read failed \(exit 1\): HTTP 502/,
	);
	assert.throws(() => readIssue(github.exec, REPOSITORY, 8, OWNER.login), /the issue read failed/);
});

test(
	"a run mark counts only in a comment of the author that the command writes as, whatever the case of the login; a mark of any other author is not a run and not an input",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = worldWithIssue(["run:mac"]);
		const bot = { login: "limen-builder-octo[bot]", type: "Bot" } as const;
		const ofTheBot = github.addComment(7, markLine(mark(1)), { user: bot, author_association: "NONE" });
		const ofTheOwner = github.addComment(7, markLine(mark(2, { outcome: "died" })));
		github.addComment(7, "A plain comment of the owner.", { created_at: at(5) });
		const runsFor = (author: string) => readIssue(github.exec, REPOSITORY, 7, author);
		const asTheBot = runsFor(bot.login);
		assert.deepEqual(
			asTheBot.marks.map((known) => [known.commentId, known.mark.attempt]),
			[[ofTheBot.id, 1]],
		);
		assert.deepEqual(
			asTheBot.view.inputs.map((input) => input.kind),
			["request", "comment"],
		);
		assert.deepEqual(
			runsFor("LIMEN-Builder-Octo[BOT]").marks.map((known) => known.commentId),
			[ofTheBot.id],
		);
		const asTheOwner = runsFor(OWNER.login);
		assert.deepEqual(
			asTheOwner.marks.map((known) => [known.commentId, known.mark.attempt]),
			[[ofTheOwner.id, 2]],
		);
		assert.deepEqual(
			asTheOwner.view.inputs.map((input) => input.kind),
			["request", "comment"],
		);
	},
);
