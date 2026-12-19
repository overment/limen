import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerNeededComment, publicationFailedComment } from "../github/documents.ts";
import { changeLabels, commentOnIssue, ensureLabels } from "../github/gh.ts";
import type { Origin } from "../github/origin.ts";
import { originOfDocument } from "../github/origin.ts";
import { readIssue } from "../github/read.ts";
import { type EndedMark, endedMarkLine } from "../github/run-mark.ts";
import { loadTemplates } from "../github/templates.ts";
import type { Call } from "../host/exec.ts";
import { OWNER } from "./fake-gh.ts";
import { hostWorld, REPOSITORY } from "./host-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const templates = loadTemplates();
const origin: Origin = { run: "alpha-7-builder-2", machine: "studio", sandbox: "none", role: "builder", model: "m" };
const mark: EndedMark = {
	run: "alpha-7-builder-2",
	role: "builder",
	machine: "studio",
	state: "ended",
	outcome: "ready",
	sawUpTo: 5,
	lastSeen: 6,
	endedAt: 9,
};

test(
	"the comment that ends a run holds its ended mark, and the read gives the mark back with the attempt and the id of its comment; of two marks of one run the first one counts",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = hostWorld();
		github.addIssue({ number: 7, labels: ["run:mac"] });
		const failed = { issue: { number: 7, title: "t" }, reason: "the push failed", origin };
		const body = publicationFailedComment(templates, failed, [endedMarkLine(mark)]);
		commentOnIssue(github.exec, REPOSITORY, 7, body);
		commentOnIssue(github.exec, REPOSITORY, 7, `again\n\n${endedMarkLine({ ...mark, outcome: "died" })}`);
		const [first] = github.comments;
		assert.equal(first?.body, body);
		const read = readIssue(github.exec, REPOSITORY, 7, OWNER.login);
		assert.deepEqual(read.view.runs, [{ ...mark, attempt: 2 }]);
		assert.deepEqual(read.marks, [{ commentId: first?.id, mark: { ...mark, attempt: 2 } }]);
		assert.deepEqual(read.view.inputs.length, 1);
		assert.deepEqual(
			github.calls.map((call) => call.argv.join(" ")).filter((call) => /git\/|commits/.test(call)),
			[],
			"the read asks GitHub for no reference and no commit",
		);
	},
);

test(
	"the labels of a run are created when they are missing, then added and removed on the issue",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = hostWorld();
		github.addIssue({ number: 7, labels: ["run:mac"] });
		assert.throws(() => changeLabels(github.exec, REPOSITORY, 7, { add: ["fast"], remove: [] }), /not found/);
		ensureLabels(github.exec, REPOSITORY, ["fast", "review", "needs-owner"]);
		changeLabels(github.exec, REPOSITORY, 7, { add: ["fast", "review"], remove: [] });
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac", "fast", "review"]);
		changeLabels(github.exec, REPOSITORY, 7, { add: [], remove: ["fast", "review"] });
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
		const created = github.calls.filter((call) => call.argv[0] === "label").map((call) => call.argv.join(" "));
		assert.deepEqual(created, [
			`label create fast --repo ${REPOSITORY}`,
			`label create review --repo ${REPOSITORY}`,
			`label create needs-owner --repo ${REPOSITORY}`,
		]);
	},
);

test(
	"ensureLabels reads every page of labels once, creates only the missing ones, and changes no color of a label that exists",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = hostWorld();
		github.labels.set("bug", "d73a4a");
		github.labels.set("docs", "0075ca");
		github.labels.set("Needs-Owner", "ededed");
		github.labels.set("fast", "fbca04");
		ensureLabels(github.exec, REPOSITORY, ["fast", "review", "needs-owner"]);
		assert.deepEqual(
			github.calls.map((call) => call.argv.join(" ")),
			[`api --paginate --slurp repos/${REPOSITORY}/labels`, `label create review --repo ${REPOSITORY}`],
		);
		assert.deepEqual([github.labels.get("Needs-Owner"), github.labels.get("fast")], ["ededed", "fbca04"]);
		assert.ok(github.labels.has("review"));
	},
);

test(
	"a label that another machine creates between the read and the create is not an error, and its color stays",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { github } = hostWorld();
		const exec = (call: Call) => {
			const answer = github.exec(call);
			if (call.argv.includes(`repos/${REPOSITORY}/labels`)) {
				github.labels.set("review", "0e8a16");
			}
			return answer;
		};
		ensureLabels(exec, REPOSITORY, ["review"]);
		assert.equal(github.labels.get("review"), "0e8a16");
		github.failWhen = (argv) => (argv[1] === "create" ? "HTTP 403: Resource not accessible by integration" : undefined);
		assert.throws(() => ensureLabels(github.exec, REPOSITORY, ["needs-owner"]), /the label needs-owner failed .*403/);
	},
);

test(
	"a failed publication and a question for the owner are comments with the reason on one line and the origin line, and they are not inputs",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const issue = { number: 7, title: "Keep the draft" };
		const failure = publicationFailedComment(
			templates,
			{ issue, reason: "gh pr create failed:\n  No commits", origin },
			[],
		);
		assert.match(failure, /^The run finished, but publication stopped\./);
		assert.match(failure, /\n- Reason: gh pr create failed: No commits\n/);
		assert.deepEqual(originOfDocument(failure), origin);
		const refused =
			"the push of the branch failed: git push failed (exit 1): ! [remote rejected] run/7 -> run/7 (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)";
		const stop = publicationFailedComment(templates, { issue, reason: refused, origin }, []);
		assert.match(stop, /^GitHub refused the push because it changes a workflow file\./);
		assert.match(stop, /Limen's apps can't edit workflows by design\./);
		assert.match(stop, /Please apply the workflow change yourself or drop it\./);
		assert.ok(stop.includes(`\n- Reason: ${refused}\n`), stop);
		assert.deepEqual(originOfDocument(stop), origin);
		assert.doesNotMatch(failure, /by design/);
		const reason = "the last 2 runs of the newest request died";
		const question = ownerNeededComment(templates, { issue, reason, origin }, ["<!-- limen-owner-needed -->"]);
		assert.match(question, /\n- Reason: the last 2 runs of the newest request died\n/);
		assert.deepEqual(originOfDocument(question), origin);
		const { github } = hostWorld();
		github.addIssue({ number: 7, labels: ["run:mac"] });
		commentOnIssue(github.exec, REPOSITORY, 7, failure);
		commentOnIssue(github.exec, REPOSITORY, 7, question);
		assert.equal(readIssue(github.exec, REPOSITORY, 7, OWNER.login).view.inputs.length, 1);
	},
);
