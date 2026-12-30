import type { Answer, Call, Exec } from "../host/exec.ts";
import { failed, fieldOf, ok, okText } from "./fake-gh.ts";
import { rollupAnswer } from "./fake-gh-rollup.ts";
import { contentsAnswer, type FakeContents, fakeContents, fileOfTheContentsApi } from "./machine-gh-files.ts";

type FakeCommit = { readonly sha: string; readonly parents: readonly string[]; readonly checks: readonly object[] };
export type FakeRepository = {
	name: string;
	isPrivate: boolean;
	visibility?: string;
	defaultBranch: string;
	hasIssues: boolean;
	mergeMethods: { squash: boolean; merge: boolean; rebase: boolean } | undefined;
	labels: string[];
	ruleFile: string | undefined;
	secrets: string[] | undefined;
	contents: FakeContents;
	history: FakeCommit[] | undefined;
};

export type MachineGh = {
	readonly exec: Exec;
	readonly calls: Call[];
	readonly repositories: Map<string, FakeRepository>;
	login: string | undefined;
	installed: boolean;
	readonly appTokens: Set<string>;
};

const NO_PERMISSION_OF_THE_APP = "Resource not accessible by integration";
const GH_TOKEN_OF_THE_TEST = "gho_testTokenOfTheOwner0123456789abcdef";

export const COMMIT_WITH_A_CHECK = "c".repeat(40);
export const CHECK_THAT_PASSED = { name: "test", status: "completed", conclusion: "success" };

export function fakeRepository(name: string, fields: Partial<FakeRepository> = {}): FakeRepository {
	return {
		name,
		isPrivate: true,
		defaultBranch: "main",
		hasIssues: true,
		mergeMethods: { squash: true, merge: true, rebase: true },
		labels: [],
		ruleFile: undefined,
		secrets: [],
		contents: fakeContents(),
		history: [{ sha: COMMIT_WITH_A_CHECK, parents: [], checks: [CHECK_THAT_PASSED] }],
		...fields,
	};
}

function repositoryJson(repository: FakeRepository) {
	const methods = repository.mergeMethods;
	return {
		full_name: repository.name,
		private: repository.isPrivate,
		visibility: repository.visibility ?? (repository.isPrivate ? "private" : "public"),
		default_branch: repository.defaultBranch,
		has_issues: repository.hasIssues,
		...(methods === undefined
			? {}
			: { allow_squash_merge: methods.squash, allow_merge_commit: methods.merge, allow_rebase_merge: methods.rebase }),
	};
}

function commitsAnswer({ history }: FakeRepository, tail: string): Answer | undefined {
	if (history === undefined) {
		return tail.startsWith("/commits") ? failed(NO_PERMISSION_OF_THE_APP, 403) : undefined;
	}
	if (tail.startsWith("/commits?sha=")) {
		return ok(history.map(({ sha, parents }) => ({ sha, parents: parents.map((parent) => ({ sha: parent })) })));
	}
	return undefined;
}

function graphqlAnswer(gh: MachineGh, call: Call): Answer {
	const field = (name: string) => fieldOf(call.argv, name, call.stdin) ?? "";
	const history = gh.repositories.get(`${field("owner")}/${field("name")}`.toLowerCase())?.history ?? [];
	const answer = rollupAnswer(field("query"), (commit) => {
		const found = history.find(({ sha }) => sha === commit);
		return found && { runs: found.checks };
	});
	return answer ?? failed("the fake gh does not know this query");
}

function apiAnswer(gh: MachineGh, path: string, call: Call): Answer {
	const [, owner = "", name = "", ...rest] = /^repos\/([^/]+)\/([^/?]+)(.*)$/.exec(path) ?? [];
	const repository = gh.repositories.get(`${owner}/${name}`.toLowerCase());
	if (repository === undefined) {
		return failed("Not Found", 404);
	}
	const tail = rest.join("");
	if (tail === "") {
		return ok(repositoryJson(repository));
	}
	if (tail === "/labels") {
		return ok([repository.labels.map((label) => ({ name: label, color: "ededed" }))]);
	}
	const answerOfTheContentsApi = repository.contents.answersOfTheContentsApi.get(
		decodeURIComponent(tail.replace(/^\/contents\//, "")),
	);
	if (tail.startsWith("/contents/") && answerOfTheContentsApi !== undefined) {
		return ok(answerOfTheContentsApi);
	}
	if (tail === "/contents/.github/limen.json") {
		const content = repository.ruleFile;
		return content === undefined ? failed("Not Found", 404) : ok(fileOfTheContentsApi(".github/limen.json", content));
	}
	if (tail.startsWith("/actions/secrets")) {
		const secrets = repository.secrets;
		return secrets === undefined
			? failed(NO_PERMISSION_OF_THE_APP, 403)
			: ok({ total_count: secrets.length, secrets: secrets.slice(0, 5).map((each) => ({ name: each })) });
	}
	return (
		commitsAnswer(repository, tail) ??
		contentsAnswer(repository.contents, repository.ruleFile, tail, call) ??
		failed(`the fake gh does not know ${path}`)
	);
}

function labelCreate(gh: MachineGh, call: Call): Answer {
	const [, , label = ""] = call.argv;
	const repository = gh.repositories.get((call.argv[4] ?? "").toLowerCase());
	if (repository === undefined) {
		return failed("Not Found", 404);
	}
	repository.labels.push(label);
	return okText();
}

const carriesAnAppToken = (gh: MachineGh, call: Call) => gh.appTokens.has(call.environment?.GH_TOKEN ?? "");

function answerOf(gh: MachineGh, call: Call): Answer {
	const [first, second] = call.argv;
	if (!gh.installed) {
		return { status: 127, stdout: "", stderr: "spawnSync gh ENOENT" };
	}
	if (first === "--version") {
		return okText("gh version 2.83.0 (2026-11-01)\n");
	}
	if (first === "auth" && second === "token") {
		return gh.login === undefined ? failed("no oauth token found for github.com") : okText(`${GH_TOKEN_OF_THE_TEST}\n`);
	}
	const asTheApp = carriesAnAppToken(gh, call);
	if (gh.login === undefined && !asTheApp) {
		return failed("Requires authentication", 401);
	}
	if (first === "label" && second === "create") {
		return labelCreate(gh, call);
	}
	if (first === "api" && second === "graphql") {
		return graphqlAnswer(gh, call);
	}
	const path = call.argv.filter((part) => !part.startsWith("-")).at(-1) ?? "";
	if (asTheApp && (path === "user" || path.includes("/actions/secrets"))) {
		return failed(NO_PERMISSION_OF_THE_APP, 403);
	}
	return first === "api" && path === "user" ? ok({ login: gh.login }) : apiAnswer(gh, path, call);
}

export function machineGh(login: string | undefined = "octo"): MachineGh {
	const gh: MachineGh = {
		calls: [],
		repositories: new Map(),
		login,
		installed: true,
		appTokens: new Set(),
		exec: (call) => {
			gh.calls.push(call);
			return answerOf(gh, call);
		},
	};
	return gh;
}

export const addRepository = (gh: MachineGh, repository: FakeRepository) =>
	gh.repositories.set(repository.name.toLowerCase(), repository);
