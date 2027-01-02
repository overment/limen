import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readIssue } from "../github/read.ts";
import type { MarkLine } from "../github/run-mark.ts";
import type { Permission } from "../github/triggers.ts";
import type { Answer, Call, Exec } from "../host/exec.ts";
import { withTokens } from "../host/github-token.ts";
import { graphqlApi } from "./fake-gh-graphql.ts";
import { closeIssueCommand, eventsApi, issueJsonOf, issuesApi } from "./fake-gh-issues.ts";
import { linkReadOf, linksApi } from "./fake-gh-links.ts";
import { type FakeCheck, type FakeReview, pullApi } from "./fake-gh-pulls.ts";

export type FakeUser = { readonly login: string; readonly type: "User" | "Bot" };
export type FakeEvent = {
	readonly event: "labeled" | "unlabeled";
	readonly label: { readonly name: string };
	readonly created_at: string;
	readonly actor: FakeUser;
	readonly performed_via_github_app?: { readonly slug: string } | null;
};
export type FakeIssue = {
	id: number;
	number: number;
	title: string;
	body: string;
	state: "open" | "closed";
	labels: string[];
	created_at: string;
	updated_at: string;
	user: FakeUser;
	parent: number | undefined;
	state_reason: string | null;
	closed_at: string | null;
	closed_by: FakeUser | null;
	events: FakeEvent[];
	blockedBy: FakeLink[];
	hiddenLinks: number;
	closingCommit: string | undefined;
};
export type FakeLink = { readonly issue: number; readonly at?: string; readonly repository?: string };
type FakeComment = {
	id: number;
	issue: number;
	body: string;
	created_at: string;
	user: FakeUser;
	author_association: string;
};
export type FakeRename = { readonly filename: string; readonly previous_filename: string };
export type FakePullRequest = {
	number: number;
	state: "open" | "closed";
	labels: string[];
	reviews: FakeReview[];
	files: (string | FakeRename)[];
	draft?: boolean;
	mergeableState: string;
	computesTo: string;
	updated_at: string;
	reportedHead?: string;
	reportedBase?: string;
	polledTip?: string;
	polledHead?: string;
	mergedHead?: string;
	mergedWith?: string;
	mergeCommit?: string;
	commitCount?: number;
	head: string;
	base: string;
	title: string;
	body: string;
	author: string;
	comments: string[];
	commentAuthors: string[];
};
export type FakeGitHub = {
	readonly exec: Exec;
	readonly repository: string;
	databaseId: number | null;
	organizationId?: string;
	readonly issues: Map<number, FakeIssue>;
	readonly comments: FakeComment[];
	readonly labels: Map<string, string>;
	readonly pullRequests: FakePullRequest[];
	readonly permissions: Map<string, Permission>;
	readonly users: Map<string, FakeUser>;
	defaultBranch?: string;
	pollNamesTheBases?: boolean;
	readonly repositoryFiles: Map<string, string>;
	readonly checks: Map<string, FakeCheck[]>;
	readonly combinedStatuses: Map<string, { state: string; statuses: { context: string; state: string }[] }>;
	readonly deletedBranches: string[];
	mergeIntoBase: (pull: FakePullRequest) => void;
	previewTree?: (pull: FakePullRequest) => string;
	readonly calls: Call[];
	token: string | undefined;
	tokenRequired: boolean;
	writer: FakeUser;
	failWhen: (argv: readonly string[]) => string | undefined;
	now: () => number;
	addIssue(fields: Partial<FakeIssue> & { number: number }): FakeIssue;
	addComment(issue: number, body: string, fields?: Partial<FakeComment>): FakeComment;
};

export const OWNER: FakeUser = { login: "octo", type: "User" };
export const BUILDER_OF_THE_WORLDS: FakeUser = { login: "limen-builder-worlds[bot]", type: "Bot" };
export const TOKEN_OF_THE_BUILDER_OF_THE_WORLDS = "ghs_tokenOfTheBuilderOfTheWorlds0123456789";
const labelEvent = (event: FakeEvent["event"], name: string, at: string, actor: FakeUser): FakeEvent => ({
	event,
	label: { name },
	created_at: at,
	actor,
});
export const secondsOnly = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString();

export const ok = (value: unknown): Answer => ({ status: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
export const okText = (stdout = ""): Answer => ({ status: 0, stdout, stderr: "" });
export const failed = (message: string, http?: number): Answer => ({
	status: 1,
	stdout: http ? JSON.stringify({ message, status: String(http) }) : "",
	stderr: http ? `gh: ${message} (HTTP ${http})\n` : `${message}\n`,
});

export function valueAfter(argv: readonly string[], ...flags: string[]): string | undefined {
	const index = argv.findIndex((part) => flags.includes(part));
	return index < 0 ? undefined : argv[index + 1];
}

export function valuesAfter(argv: readonly string[], ...flags: string[]): string[] {
	return argv.flatMap((part, index) => (flags.includes(part) ? [argv[index + 1] ?? ""] : []));
}

export function fieldOf(argv: readonly string[], name: string, stdin: string | undefined): string | undefined {
	const field = valuesAfter(argv, "-f", "-F", "--field", "--raw-field").find((value) => value.startsWith(`${name}=`));
	const value = field?.slice(name.length + 1);
	return value === "@-" ? stdin : value;
}

export function branchHead(bare: string, branch: string): string | undefined {
	const reference = `refs/heads/${branch}`;
	const loose = join(bare, reference);
	if (existsSync(loose)) {
		return readFileSync(loose, "utf8").trim();
	}
	const packed = join(bare, "packed-refs");
	const lines = existsSync(packed) ? readFileSync(packed, "utf8").split("\n") : [];
	return lines.find((line) => line.endsWith(` ${reference}`))?.split(" ")[0];
}

type Handler = (call: Call, github: FakeGitHub) => Answer | undefined;

export const FAKE_TOKEN = "gho_fakeOwnerToken0123456789abcdefABCDEF";
const ID_OF_THE_FIRST_FAKE_ISSUE = 6_536_600_000;

function userOfToken(call: Call, github: FakeGitHub): FakeUser | undefined {
	const token = call.environment?.GH_TOKEN;
	if (token === undefined) {
		return undefined;
	}
	return github.users.get(token) ?? (token === github.token ? OWNER : undefined);
}

const MARK_THAT_ONLY_THE_WRITER_WRITES = "<!-- limen-run ";
const authorOfAPlanted = (github: FakeGitHub, body: string) =>
	body.includes(MARK_THAT_ONLY_THE_WRITER_WRITES) ? github.writer : OWNER;

function authorOfAPlantedComment(github: FakeGitHub, body: string): Pick<FakeComment, "user" | "author_association"> {
	const user = authorOfAPlanted(github, body);
	return { user, author_association: user.type === "Bot" ? "NONE" : "OWNER" };
}

export const authorOf = (call: Call, github: FakeGitHub): FakeUser => userOfToken(call, github) ?? OWNER;

const writtenBy = (call: Call, github: FakeGitHub): Partial<FakeComment> => {
	const user = authorOf(call, github);
	return { user, author_association: user.type === "Bot" ? "NONE" : "OWNER" };
};

function authAnswer(call: Call, github: FakeGitHub): Answer | undefined {
	const withoutTheToken = github.tokenRequired && userOfToken(call, github) === undefined;
	return withoutTheToken ? failed("Requires authentication", 401) : undefined;
}

const withNoLinks = () => ({ blockedBy: [], hiddenLinks: 0, closingCommit: undefined });

export function fakeGitHub(repository: string, bare: string): FakeGitHub {
	const handlers = handlersFor(bare);
	let nextId = 1000;
	const github: FakeGitHub = {
		repository,
		databaseId: 12345,
		issues: new Map(),
		comments: [],
		labels: new Map(),
		pullRequests: [],
		permissions: new Map([[OWNER.login, "admin"]]),
		users: new Map([[TOKEN_OF_THE_BUILDER_OF_THE_WORLDS, BUILDER_OF_THE_WORLDS]]),
		repositoryFiles: new Map(),
		checks: new Map(),
		combinedStatuses: new Map(),
		deletedBranches: [],
		mergeIntoBase: () => undefined,
		calls: [],
		token: FAKE_TOKEN,
		tokenRequired: false,
		writer: OWNER,
		failWhen: () => undefined,
		now: () => Date.now(),
		exec: (call) => {
			github.calls.push(call);
			const refused = authAnswer(call, github);
			if (refused) {
				return refused;
			}
			const failure = github.failWhen(call.argv);
			if (failure) {
				return failed(failure);
			}
			for (const handler of handlers) {
				const answer = handler(call, github);
				if (answer) {
					return answer;
				}
			}
			return failed(`the fake gh does not know: gh ${call.argv.join(" ")}`);
		},
		addIssue(fields) {
			const created = fields.created_at ?? secondsOnly(github.now() - 60_000);
			const issue: FakeIssue = {
				id: ID_OF_THE_FIRST_FAKE_ISSUE + fields.number,
				parent: undefined,
				state_reason: null,
				closed_at: null,
				closed_by: null,
				title: `Issue ${fields.number}`,
				body: "",
				state: "open",
				labels: [],
				created_at: created,
				updated_at: created,
				user: authorOfAPlanted(github, fields.body ?? ""),
				events: [],
				...withNoLinks(),
				...fields,
			};
			const labelled = issue.labels.map((name): FakeEvent => labelEvent("labeled", name, created, issue.user));
			issue.events = [...labelled, ...issue.events];
			github.issues.set(issue.number, issue);
			return issue;
		},
		addComment(issue, body, fields = {}) {
			nextId += 1;
			const comment: FakeComment = {
				id: nextId,
				issue,
				body,
				created_at: secondsOnly(github.now()),
				...authorOfAPlantedComment(github, body),
				...fields,
			};
			github.comments.push(comment);
			Object.assign(github.issues.get(issue) ?? {}, { updated_at: secondsOnly(github.now()) });
			return comment;
		},
	};
	return github;
}

const FLAGS_WITH_A_VALUE = ["--method", "-X", "-f", "-F", "--field", "--raw-field", "--jq", "-H", "--repo"];

export function apiPathOf(argv: readonly string[]): string | undefined {
	for (let index = 1; index < argv.length; index += 1) {
		const part = argv[index] ?? "";
		if (FLAGS_WITH_A_VALUE.includes(part)) {
			index += 1;
			continue;
		}
		if (!part.startsWith("-")) {
			return part;
		}
	}
	return undefined;
}

export const pollOf = (repository: string) => `the poll of ${repository}`;

export function requestOf(call: Pick<Call, "argv" | "stdin">): string | undefined {
	const path = apiPathOf(call.argv);
	const repository = `${fieldOf(call.argv, "owner", call.stdin)}/${fieldOf(call.argv, "name", call.stdin)}`;
	if (path !== "graphql") {
		return path;
	}
	const query = fieldOf(call.argv, "query", call.stdin) ?? "";
	const read = linkReadOf(call);
	if (read) {
		return `the ${read} of ${repository}#${fieldOf(call.argv, "number", call.stdin)}`;
	}
	return query.includes("collaborators(") ? `the title proof of ${repository}` : pollOf(repository);
}

export const requestsOf = (calls: readonly Pick<Call, "argv" | "stdin">[]) =>
	calls.map((call) => (call.argv[0] === "api" ? requestOf(call) : undefined) ?? call.argv.join(" "));

export type Api = { readonly method: string; readonly path: string; readonly call: Call; readonly github: FakeGitHub };

function openIssuesNewestChangeFirst(github: FakeGitHub) {
	return [...github.issues.values()]
		.filter((issue) => issue.state === "open")
		.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
		.map((issue) => issueJsonOf(github, issue));
}

function readApi({ method, path, call, github }: Api): Answer | undefined {
	if (method !== "GET") {
		return undefined;
	}
	const prefix = `repos/${github.repository}`;
	if (path === prefix) {
		return ok({ full_name: github.repository, default_branch: "main" });
	}
	if (path === `${prefix}/labels`) {
		return labelPages(call, github);
	}
	if (path.startsWith(`${prefix}/issues?state=open&`)) {
		return ok([openIssuesNewestChangeFirst(github)]);
	}
	const permission = new RegExp(`^${prefix}/collaborators/([^/]+)/permission$`).exec(path);
	if (permission) {
		return ok({ permission: github.permissions.get(permission[1] ?? "") ?? "none" });
	}
	const collaborator = new RegExp(`^${prefix}/collaborators/([^/]+)$`).exec(path)?.[1];
	if (collaborator !== undefined) {
		const known = [...github.permissions].some(
			([login, access]) => login.toLowerCase() === collaborator && access !== "none",
		);
		return known ? ok("") : { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
	}
	const [, number, comments] = new RegExp(`^${prefix}/issues/(\\d+)(/comments)?$`).exec(path) ?? [];
	const ofAPullRequest = github.pullRequests.some((pull) => pull.number === Number(number));
	if (comments && ofAPullRequest) {
		return ok([github.comments.filter((comment) => comment.issue === Number(number))]);
	}
	const issue = github.issues.get(Number(number));
	if (!issue) {
		return number ? failed("Not Found", 404) : undefined;
	}
	if (comments) {
		return ok([github.comments.filter((comment) => comment.issue === issue.number)]);
	}
	return ok(issueJsonOf(github, issue));
}

function editLabels(call: Call, github: FakeGitHub): Answer | undefined {
	const issue = github.issues.get(Number(call.argv[2]));
	if (!issue) {
		return failed("issue not found");
	}
	const add = valuesAfter(call.argv, "--add-label");
	const remove = valuesAfter(call.argv, "--remove-label");
	const inTheRepository = (label: string) => github.labels.has(label) || issue.labels.includes(label);
	const missing = [...add.filter((label) => !github.labels.has(label)), ...remove].find(
		(label) => !inTheRepository(label),
	);
	if (missing) {
		return failed(`'${missing}' not found`);
	}
	const now = secondsOnly(github.now());
	const actor = authorOf(call, github);
	const added = add.filter((label) => !issue.labels.includes(label));
	const removed = remove.filter((label) => issue.labels.includes(label));
	issue.events.push(
		...added.map((name) => labelEvent("labeled", name, now, actor)),
		...removed.map((name) => labelEvent("unlabeled", name, now, actor)),
	);
	issue.labels = [...new Set([...issue.labels.filter((label) => !remove.includes(label)), ...add])];
	issue.updated_at = now;
	return okText(`https://github.com/${github.repository}/issues/${issue.number}\n`);
}

const LABELS_ON_A_PAGE = 2;

function labelPages(call: Call, github: FakeGitHub): Answer {
	const labels = [...github.labels].map(([name, color]) => ({ name, color }));
	const pages = [];
	for (let start = 0; start < labels.length; start += LABELS_ON_A_PAGE) {
		pages.push(labels.slice(start, start + LABELS_ON_A_PAGE));
	}
	const everyPage = call.argv.includes("--paginate") && call.argv.includes("--slurp");
	if (!everyPage) {
		return ok(pages[0] ?? []);
	}
	return ok(pages.length > 0 ? pages : [[]]);
}

function createLabel(call: Call, github: FakeGitHub): Answer {
	const name = call.argv[2] ?? "";
	const existing = [...github.labels.keys()].find((label) => label.toLowerCase() === name.toLowerCase());
	if (existing !== undefined && !call.argv.includes("--force")) {
		return failed(`label with name "${name}" already exists; use \`--force\` to update its color and description`);
	}
	const randomColor = `random-color-${github.calls.length}`;
	github.labels.set(existing ?? name, valueAfter(call.argv, "--color") ?? randomColor);
	return okText();
}

function openPullRequest(call: Call, github: FakeGitHub, bare: string): Answer {
	const head = valueAfter(call.argv, "--head") ?? "";
	const base = valueAfter(call.argv, "--base") ?? "";
	const headSha = branchHead(bare, head);
	if (!headSha || headSha === branchHead(bare, base)) {
		return failed(`pull request create failed: No commits between ${base} and ${head}`);
	}
	const other = github.pullRequests.find((pull) => pull.state === "open" && pull.head === head && pull.base === base);
	if (other) {
		const url = `https://github.com/${github.repository}/pull/${other.number}`;
		return failed(`a pull request for branch "${head}" into branch "${base}" already exists:\n${url}`);
	}
	const title = valueAfter(call.argv, "--title") ?? "";
	const author = authorOf(call, github).login;
	const number = nextNumberOfAnIssueOrAPullRequest(github);
	github.pullRequests.push({
		...newPullRequestFields(number, github.now()),
		head,
		base,
		title,
		body: call.stdin ?? "",
		author,
		comments: [],
		commentAuthors: [],
	});
	return okText(`https://github.com/${github.repository}/pull/${number}\n`);
}

export const nextNumberOfAnIssueOrAPullRequest = (github: FakeGitHub) =>
	1 + Math.max(0, ...github.issues.keys(), ...github.pullRequests.map((pull) => pull.number));

export const newPullRequestFields = (number: number, at = Date.now()) => ({
	number,
	state: "open" as const,
	labels: [],
	reviews: [],
	files: [],
	mergeableState: "unknown",
	computesTo: "clean",
	updated_at: secondsOnly(at),
});

function commentOnPullRequest(call: Call, github: FakeGitHub): Answer {
	const pullRequest = github.pullRequests.find(
		(candidate) => candidate.number === Number(call.argv[2]) || candidate.head === call.argv[2],
	);
	if (!pullRequest) {
		return failed(`no pull requests found for branch "${call.argv[2]}"`);
	}
	pullRequest.comments.push(call.stdin ?? "");
	pullRequest.commentAuthors.push(authorOf(call, github).login);
	const comment = github.addComment(pullRequest.number, call.stdin ?? "", writtenBy(call, github));
	return okText(`https://github.com/${github.repository}/pull/${pullRequest.number}#issuecomment-${comment.id}\n`);
}

function handlersFor(bare: string): Handler[] {
	const api: Handler = (call, github) => {
		const path = apiPathOf(call.argv);
		if (call.argv[0] !== "api" || !path) {
			return undefined;
		}
		const method = valueAfter(call.argv, "--method", "-X") ?? "GET";
		const request = { method, path, call, github };
		return (
			linksApi(request, bare) ??
			graphqlApi(request, bare) ??
			eventsApi(request) ??
			issuesApi(request) ??
			pullApi(request, bare) ??
			readApi(request)
		);
	};
	const command: Handler = (call, github) => {
		const [noun, verb] = call.argv;
		const words = `${noun} ${verb}`;
		if (noun === "api") {
			return undefined;
		}
		if (valueAfter(call.argv, "--repo") !== github.repository) {
			return failed(`wrong --repo in gh ${call.argv.join(" ")}`);
		}
		if (words === "label create") {
			return createLabel(call, github);
		}
		if (words === "issue edit") {
			return editLabels(call, github);
		}
		if (words === "issue comment") {
			github.addComment(Number(call.argv[2]), call.stdin ?? "", writtenBy(call, github));
			return okText("https://github.com/comment\n");
		}
		if (words === "issue close") {
			return closeIssueCommand(call, github);
		}
		if (words === "pr create") {
			return openPullRequest(call, github, bare);
		}
		return words === "pr comment" ? commentOnPullRequest(call, github) : undefined;
	};
	return [api, command];
}

export const markLine = (mark: MarkLine) => `<!-- limen-run ${JSON.stringify(mark)} -->`;

export const runMarksOf = (github: FakeGitHub, issue: number, writer = BUILDER_OF_THE_WORLDS.login) =>
	readIssue(
		withTokens(github.exec, () => FAKE_TOKEN),
		github.repository,
		issue,
		writer,
	).view.runs;

const A_MARK_AND_THE_GAP_AFTER_IT = /<!-- limen-run \{.*\} -->\n\n/;
export const withoutTheMark = (body: string | undefined) => (body ?? "").replace(A_MARK_AND_THE_GAP_AFTER_IT, "");
