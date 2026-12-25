import type { Role } from "../extension/roles.ts";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import { withOrigin } from "../github/documents.ts";
import { branchName, runId } from "../github/names.ts";
import type { MarkLine } from "../github/run-mark.ts";
import type { WakeWorld } from "./repository-wake-script.ts";

export const REPOSITORY = "acme/shop";
export const ISSUE = 7;
export const WAKE_URL = "https://bot.example.org/hooks/limen";
export const WAKE_TOKEN = "s3cr3t-token_value~1+2/3==";
export const WAKE_AUTH = `Bearer ${WAKE_TOKEN}`;
export const RUN_ID_OF_THE_WORKFLOW = "4242";
export const ISSUE_URL = `https://github.com/${REPOSITORY}/issues/${ISSUE}`;
export const PULL_URL = `https://github.com/${REPOSITORY}/pull/8`;
export const BODY_OF_AN_ANSWER_OF_THE_BOT = "a body that the bot answered";
const STATUSES_WITH_NO_BODY = [204, 205, 304];
const LABEL_AT = "2026-12-06T10:00:00Z";
const API = "https://api.github.com";

export type CommentOfTheFake = {
	readonly body: string;
	readonly created_at: string;
	readonly user: { readonly login: string; readonly type: string };
};
export type BotAnswer = number | "no answer";
export type Sent = {
	readonly url: string;
	readonly headers: Headers;
	readonly body: unknown;
	readonly redirect: string | undefined;
};
export type FakeGitHub = { readonly comments: (read: number) => readonly CommentOfTheFake[] };

const origin = (run: string, role: Role) => ({ run, machine: "studio-1", sandbox: "none", role, model: "opus" });

export const byTheApp = (body: string, at = "2026-12-06T09:59:50Z"): CommentOfTheFake => ({
	body,
	created_at: at,
	user: { login: "limen-builder[bot]", type: "Bot" },
});
export const byAPerson = (body: string): CommentOfTheFake => ({
	body,
	created_at: "2026-12-06T09:59:55Z",
	user: { login: "octo", type: "User" },
});

const runName = (role: Role, attempt: number) => runId({ repository: "shop", issue: ISSUE, role, attempt });

export function markComment(role: Role, attempt: number, state: MarkLine["state"], outcome: string): string {
	const run = runName(role, attempt);
	const mark: MarkLine = { run, role, machine: "studio-1", state, outcome, sawUpTo: 1, lastSeen: 1, endedAt: 2 };
	return withOrigin([`The run ended: ${outcome}.`, `<!-- limen-run ${JSON.stringify(mark)} -->`], origin(run, role));
}

export const questionOfARun = (attempt: number, first: string) =>
	withOrigin([first, "More words.", LINE_OF_A_QUESTION_TO_THE_OWNER], origin(runName("builder", attempt), "builder"));

const repository = { full_name: REPOSITORY, owner: { login: "acme" }, visibility: "private", private: true };
export const AUTHOR = { login: "octo-friend", id: 4711, type: "User" };
const issue = {
	number: ISSUE,
	title: "The cart keeps its items",
	html_url: ISSUE_URL,
	updated_at: LABEL_AT,
	user: AUTHOR,
};

export const labelEvent = (action: "labeled" | "unlabeled", label: string) => ({
	name: "issues",
	payload: { action, issue, label: { name: label }, repository, sender: { login: "limen-builder[bot]" } },
});

export function mergeEvent(change: { merged?: boolean; ref?: string; from?: string } = {}) {
	const pull = {
		number: 8,
		title: "The cart keeps its items",
		html_url: PULL_URL,
		merged: change.merged ?? true,
		head: { ref: change.ref ?? branchName(ISSUE), repo: { full_name: change.from ?? REPOSITORY } },
		base: { ref: "main", repo: { full_name: REPOSITORY } },
	};
	return { name: "pull_request_target", payload: { action: "closed", number: 8, pull_request: pull, repository } };
}

function answerOfGitHub(url: URL, github: FakeGitHub, reads: { comments: number }): Response {
	const path = url.pathname.replace(`/repos/${REPOSITORY}/`, "");
	if (path === `issues/${ISSUE}/comments`) {
		reads.comments += url.searchParams.get("page") === "1" ? 1 : 0;
		return Response.json(github.comments(reads.comments));
	}
	if (path === `issues/${ISSUE}`) {
		return Response.json(issue);
	}
	return new Response("not found", { status: 404 });
}

export type Scene = {
	readonly event: { readonly name: string; readonly payload: object };
	readonly github?: FakeGitHub;
	readonly bot?: readonly BotAnswer[];
	readonly env?: Readonly<Record<string, string | undefined>>;
};
export type Seen = {
	readonly code: number;
	readonly sent: Sent[];
	readonly lines: string[];
	readonly outputs: string[];
	readonly waits: number[];
	readonly commentReads: number;
};

export const SECRETS = { LIMEN_WAKE_URL: WAKE_URL, LIMEN_WAKE_AUTH: WAKE_AUTH };

function botAnswer(answers: readonly BotAnswer[], index: number): Response {
	const answer = answers[Math.min(index, answers.length - 1)] ?? 200;
	if (answer === "no answer") {
		const cause = { code: "ENOTFOUND", message: `getaddrinfo ENOTFOUND ${new URL(WAKE_URL).host}` };
		throw new TypeError(`fetch failed to ${WAKE_URL}`, { cause });
	}
	const body = STATUSES_WITH_NO_BODY.includes(answer) ? null : BODY_OF_AN_ANSWER_OF_THE_BOT;
	return new Response(body, { status: answer });
}

export function worldOf(wake: (world: WakeWorld) => Promise<number>) {
	return async (scene: Scene): Promise<Seen> => {
		const sent: Sent[] = [];
		const lines: string[] = [];
		const outputs: string[] = [];
		const waits: number[] = [];
		const reads = { comments: 0 };
		const github: FakeGitHub = scene.github ?? { comments: () => [] };
		const world: WakeWorld = {
			env: { GITHUB_EVENT_NAME: scene.event.name, GITHUB_RUN_ID: RUN_ID_OF_THE_WORKFLOW, ...SECRETS, ...scene.env },
			readEvent: () => scene.event.payload,
			fetch: async (url, init) => {
				if (url.startsWith(API)) {
					return answerOfGitHub(new URL(url), github, reads);
				}
				const body: unknown = JSON.parse(String(init.body));
				sent.push({ url, headers: new Headers(init.headers), body, redirect: init.redirect });
				return botAnswer(scene.bot ?? [200], sent.length - 1);
			},
			sleep: async (ms) => {
				waits.push(ms);
			},
			log: (line) => {
				lines.push(line);
			},
			output: (line) => {
				outputs.push(line);
			},
		};
		const code = await wake(world);
		return { code, sent, lines, outputs, waits, commentReads: reads.comments };
	};
}

export function bodySent(seen: Seen, index = 0): Readonly<Record<string, unknown>> {
	const body = seen.sent[index]?.body;
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new Error(`The wake ${index} sent no JSON object: ${seen.lines.join(" / ")}`);
	}
	return { ...body };
}
