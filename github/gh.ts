import type { Outcome } from "../extension/roles.ts";
import { type Answer, type Exec, firstLineOf, succeeded } from "../host/exec.ts";
import type { MergeMethod } from "../loop/world.ts";
import { fieldsOf, readPages, textIn } from "./api-json.ts";
import { branchName } from "./names.ts";

export type Actor = "builder" | "reviewer";
export type Branch = { readonly repository: string; readonly head: string; readonly base: string };
export type Action =
	| {
			readonly kind: "open-pull-request";
			readonly actor: Actor;
			readonly branch: Branch;
			readonly title: string;
			readonly body: string;
	  }
	| {
			readonly kind: "comment-on-pull-request";
			readonly actor: Actor;
			readonly head: string;
			readonly pullRequest?: number;
			readonly body: string;
	  }
	| { readonly kind: "comment"; readonly actor: Actor; readonly issue: number; readonly body: string }
	| { readonly kind: "close-as-completed"; readonly actor: Actor; readonly issue: number }
	| {
			readonly kind: "review";
			readonly actor: "reviewer";
			readonly pullRequest: number;
			readonly commit: string;
			readonly event: Outcome<"reviewer">;
			readonly body: string;
	  }
	| {
			readonly kind: "labels";
			readonly actor: Actor;
			readonly issue: number;
			readonly add: readonly string[];
			readonly remove: readonly string[];
	  };

type GhCommand = { readonly actor: Actor; readonly argv: readonly string[]; readonly stdin?: string };

const BODY_FROM_STDIN = ["--body-file", "-"];
const EVENT_OF_A_VERDICT: Readonly<Record<Outcome<"reviewer">, string>> = {
	approve: "APPROVE",
	"request-changes": "REQUEST_CHANGES",
};
const repeated = (flag: string, values: readonly string[]) => values.flatMap((value) => [flag, value]);

export function ghCommandFor(action: Action, repository: string): GhCommand {
	switch (action.kind) {
		case "open-pull-request": {
			const { repository: target, head, base } = action.branch;
			const where = ["--repo", target, "--head", head, "--base", base];
			return {
				actor: action.actor,
				argv: ["pr", "create", ...where, "--title", action.title, ...BODY_FROM_STDIN],
				stdin: action.body,
			};
		}
		case "comment-on-pull-request":
			return {
				actor: action.actor,
				argv: ["pr", "comment", String(action.pullRequest ?? action.head), "--repo", repository, ...BODY_FROM_STDIN],
				stdin: action.body,
			};
		case "comment":
			return {
				actor: action.actor,
				argv: ["issue", "comment", String(action.issue), "--repo", repository, ...BODY_FROM_STDIN],
				stdin: action.body,
			};
		case "close-as-completed":
			return {
				actor: action.actor,
				argv: ["issue", "close", String(action.issue), "--repo", repository, "--reason", "completed"],
			};
		case "review": {
			const path = `repos/${repository}/pulls/${action.pullRequest}/reviews`;
			const fields = ["-f", `commit_id=${action.commit}`, "-f", `event=${EVENT_OF_A_VERDICT[action.event]}`];
			return {
				actor: action.actor,
				argv: ["api", "--method", "POST", path, ...fields, "--field", "body=@-"],
				stdin: action.body,
			};
		}
		case "labels": {
			const changes = [...repeated("--add-label", action.add), ...repeated("--remove-label", action.remove)];
			return { actor: action.actor, argv: ["issue", "edit", String(action.issue), "--repo", repository, ...changes] };
		}
	}
}

export const runGhCommand = (gh: Exec, command: GhCommand): Answer =>
	gh({ argv: command.argv, actor: command.actor, ...(command.stdin === undefined ? {} : { stdin: command.stdin }) });

const ANSWER_WHEN_ANOTHER_MACHINE_CREATED_THE_LABEL = /^label with name ".*" already exists/m;

const sameLabel = (name: string) => name.toLowerCase();

export function missingLabels(gh: Exec, repository: string, needed: readonly string[]): string[] {
	const labels = readPages(gh, `repos/${repository}/labels`, "the label read");
	const existing = new Set(labels.map((label) => sameLabel(textIn(fieldsOf(label, "a label"), "name", "a label"))));
	return needed.filter((name) => !existing.has(sameLabel(name)));
}

export function createLabel(gh: Exec, repository: string, label: string): void {
	const answer = gh({ argv: ["label", "create", label, "--repo", repository] });
	if (!ANSWER_WHEN_ANOTHER_MACHINE_CREATED_THE_LABEL.test(answer.stderr)) {
		succeeded(answer, `the label ${label}`);
	}
}

export function ensureLabels(gh: Exec, repository: string, labels: readonly string[]): string[] {
	const missing = missingLabels(gh, repository, labels);
	for (const label of missing) {
		createLabel(gh, repository, label);
	}
	return missing;
}

type LabelChange = { readonly add: readonly string[]; readonly remove: readonly string[] };

export function changeLabels(gh: Exec, repository: string, issue: number, change: LabelChange): void {
	const command = ghCommandFor({ kind: "labels", actor: "builder", issue, ...change }, repository);
	succeeded(runGhCommand(gh, command), `the label change on #${issue}`);
}

export function closeAsCompleted(gh: Exec, repository: string, issue: number): void {
	const command = ghCommandFor({ kind: "close-as-completed", actor: "builder", issue }, repository);
	succeeded(runGhCommand(gh, command), `the close of #${issue}`);
}

type NewIssue = { readonly title: string; readonly body: string; readonly labels: readonly string[] };

export const openIssue = (gh: Exec, repository: string, issue: NewIssue): Answer =>
	gh({
		argv: ["api", "--method", "POST", `repos/${repository}/issues`, "--input", "-"],
		actor: "builder",
		stdin: JSON.stringify(issue),
	});

export function commentOnIssue(gh: Exec, repository: string, issue: number, body: string): void {
	const command = ghCommandFor({ kind: "comment", actor: "builder", issue, body }, repository);
	succeeded(runGhCommand(gh, command), `the comment on #${issue}`);
}

export function updatePullBranch(gh: Exec, repository: string, pullRequest: number, head: string): void {
	const path = `repos/${repository}/pulls/${pullRequest}/update-branch`;
	const argv = ["api", "--method", "PUT", path, "-f", `expected_head_sha=${head}`];
	succeeded(gh({ argv, actor: "builder" }), "the branch update");
}

export function mergePullRequest(
	gh: Exec,
	repository: string,
	pullRequest: number,
	head: string,
	method: MergeMethod,
	mergedAt?: (commit: string) => void,
): string | undefined {
	const path = `repos/${repository}/pulls/${pullRequest}/merge`;
	const argv = ["api", "--method", "PUT", path, "-f", `sha=${head}`, "-f", `merge_method=${method}`];
	const answer = gh({ argv, actor: "builder" });
	if (answer.status !== 0) {
		return firstLineOf(answer.stderr || answer.stdout);
	}
	if (mergedAt) {
		const result = fieldsOf(JSON.parse(answer.stdout), "the merge response");
		if (result.merged !== true) {
			return "GitHub did not confirm the merge";
		}
		mergedAt(textIn(result, "sha", "the merge response"));
	}
	return undefined;
}

export function deleteRunBranch(gh: Exec, repository: string, issue: number): string | undefined {
	const path = `repos/${repository}/git/refs/heads/${branchName(issue)}`;
	const answer = gh({ argv: ["api", "--method", "DELETE", path], actor: "builder" });
	return answer.status === 0 ? undefined : firstLineOf(answer.stderr || answer.stdout);
}
