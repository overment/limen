import type { Answer, Call, Exec } from "../host/exec.ts";
import { failed, ok, okText } from "./fake-gh.ts";
import { contentsAnswer, type FakeContents, fakeContents, fileOfTheContentsApi } from "./machine-gh-files.ts";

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
		contentsAnswer(repository.contents, repository.ruleFile, tail, call) ?? failed(`the fake gh does not know ${path}`)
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
