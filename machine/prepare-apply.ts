import { type Fields, fieldsOf, numberIn, parseJson, textIn } from "../github/api-json.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Exec, succeeded } from "../host/exec.ts";
import { type FileStep, type Prepare, writesIn } from "./prepare.ts";
import { BRANCH_OF_THE_PREPARE_PULL_REQUEST, repositoryText } from "./repository-templates.ts";

export type Outcome = { readonly outcome: "changed" | "unchanged" | "refused"; readonly line: string };
type PullRequestOpened = Outcome & { readonly number?: number };

const MODE_OF_A_PLAIN_FILE = "100644";
const ANSWER_WHEN_THE_BRANCH_EXISTS = /Reference already exists/;

function send(gh: Exec, method: string, path: string, body: object, what: string): Fields {
	const answer = gh({ argv: ["api", "--method", method, path, "--input", "-"], stdin: JSON.stringify(body) });
	return fieldsOf(parseJson(succeeded(answer, what), what), what);
}

function read(gh: Exec, path: string, what: string): Fields {
	return fieldsOf(parseJson(succeeded(gh({ argv: ["api", path] }), `the read of ${what}`), what), what);
}

const stepWords = (step: FileStep) =>
	step.state === "add" ? `add a pointer to ${step.path}` : `${step.state} ${step.path}`;

export const filesInWords = (prepare: Prepare) => writesIn(prepare.steps).map(stepWords).join("; ");

function commitOfTheFiles(gh: Exec, prepare: Prepare, title: string): string {
	const repo = `repos/${prepare.repository}`;
	const branch = read(gh, `${repo}/branches/${prepare.defaultBranch}`, `the branch ${prepare.defaultBranch}`);
	const head = fieldsOf(branch.commit, "the head of the branch");
	const parent = textIn(head, "sha", "the head of the branch");
	const baseTree = textIn(fieldsOf(fieldsOf(head.commit, "the commit").tree, "the tree"), "sha", "the tree");
	const tree = writesIn(prepare.steps).map(({ path, content }) => ({
		path,
		mode: MODE_OF_A_PLAIN_FILE,
		type: "blob",
		content: content ?? "",
	}));
	const madeTree = send(gh, "POST", `${repo}/git/trees`, { base_tree: baseTree, tree }, "the tree of the files");
	const commit = { message: title, tree: textIn(madeTree, "sha", "the tree"), parents: [parent] };
	return textIn(send(gh, "POST", `${repo}/git/commits`, commit, "the commit of the files"), "sha", "the commit");
}

function pointTheBranch(gh: Exec, prepare: Prepare, sha: string) {
	const repo = `repos/${prepare.repository}`;
	const ref = `heads/${BRANCH_OF_THE_PREPARE_PULL_REQUEST}`;
	try {
		send(gh, "POST", `${repo}/git/refs`, { ref: `refs/${ref}`, sha }, "the branch of the pull request");
	} catch (error) {
		if (!ANSWER_WHEN_THE_BRANCH_EXISTS.test(messageOf(error))) {
			throw error;
		}
		send(gh, "PATCH", `${repo}/git/refs/${ref}`, { sha, force: true }, "the move of the branch");
	}
}

export function openThePreparePullRequest(gh: Exec, prepare: Prepare, rule: string): PullRequestOpened {
	if (prepare.waiting !== undefined || writesIn(prepare.steps).length === 0) {
		return { outcome: "unchanged", line: "No pull request is needed." };
	}
	try {
		const title = repositoryText("prepare.title");
		const sha = commitOfTheFiles(gh, prepare, title);
		pointTheBranch(gh, prepare, sha);
		const body = repositoryText("prepare.body", { "prepare.files": filesInWords(prepare), "prepare.rule": rule });
		const pull = { title, head: BRANCH_OF_THE_PREPARE_PULL_REQUEST, base: prepare.defaultBranch, body };
		const opened = send(gh, "POST", `repos/${prepare.repository}/pulls`, pull, "the pull request");
		const number = numberIn(opened, "number", "the pull request");
		return { outcome: "changed", number, line: `Opened #${number}: ${textIn(opened, "html_url", "the pull request")}` };
	} catch (error) {
		return { outcome: "refused", line: messageOf(error) };
	}
}
