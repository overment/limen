import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import type { WakeWorld } from "./repository-wake-script.ts";

export const REPOSITORY = "acme/shop";
export const RUN_ID_OF_THE_WORKFLOW = "4242";
export const NOW = Date.parse("2026-12-06T12:00:00Z");
export const HOUR = 3_600_000;
const API = "https://api.github.com/repos/acme/shop";
const WEB = "https://github.com/acme/shop";

export type User = { readonly login: string; readonly id: number; readonly type: "User" | "Bot" };
export const ANN: User = { login: "ann", id: 11, type: "User" };
export const BEN: User = { login: "ben-k", id: 22, type: "User" };
export const CAT: User = { login: "Cat", id: 33, type: "User" };
export const STRANGER: User = { login: "stranger", id: 44, type: "User" };
export const LIMEN: User = { login: "limen-builder[bot]", id: 99, type: "Bot" };
const MEMBERS = [ANN, BEN, CAT];

export const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
export const issue = (change: object = {}) => ({
	number: 7,
	title: "The cart keeps its items",
	html_url: `${WEB}/issues/7`,
	updated_at: ago(0),
	body: "",
	user: ANN,
	assignees: [],
	...change,
});
export const pull = (change: object = {}) => ({
	number: 8,
	title: "Keep the items",
	html_url: `${WEB}/pull/8`,
	body: "",
	user: LIMEN,
	assignees: [],
	merged: false,
	draft: false,
	head: { ref: "run/7", sha: "abc", repo: { full_name: REPOSITORY } },
	...change,
});
export const comment = (user: User, body: string, change: object = {}) => ({
	user,
	body,
	html_url: `${WEB}/issues/7#issuecomment-1`,
	created_at: ago(0),
	...change,
});
export const question = (first: string, change: object = {}) =>
	comment(LIMEN, `${first}\n\nMore words.\n${LINE_OF_A_QUESTION_TO_THE_OWNER}`, change);

const repository = { full_name: REPOSITORY, visibility: "private", private: true };
export const event = (name: string, payload: object) => ({ name, payload: { repository, ...payload } });
export type Event = ReturnType<typeof event>;

export type Scene = {
	readonly event: Event;
	readonly github?: Readonly<Record<string, unknown>>;
	readonly rule?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
};
export type Wake = {
	readonly to: number;
	readonly name: string;
	readonly key: string;
	readonly body: Readonly<Record<string, unknown>>;
};

function answerOfGitHub(url: string, routes: Readonly<Record<string, unknown>>): Response {
	const { pathname, searchParams } = new URL(url);
	const path = pathname.slice(new URL(API).pathname.length + 1);
	const login = /^collaborators\/(.+)\/permission$/.exec(path)?.[1];
	if (login !== undefined) {
		const member = MEMBERS.find((each) => each.login.toLowerCase() === login);
		const known = member ?? (login === STRANGER.login ? STRANGER : undefined);
		const permission = member ? "write" : "none";
		return known ? Response.json({ permission, user: known }) : new Response("no such user", { status: 404 });
	}
	const defaults: Readonly<Record<string, unknown>> = {
		"": repository,
		"issues/7": issue(),
		"issues/7/comments": [],
		"issues/8/comments": [],
		"pulls/8/comments": [],
		"pulls/8/reviews": [],
		"pulls/8": pull(),
	};
	const answer = Object.hasOwn(routes, path) ? routes[path] : defaults[path];
	if (answer === undefined) {
		return new Response("not found", { status: 404 });
	}
	const value: unknown = typeof answer === "function" ? answer(searchParams) : answer;
	return Response.json(Array.isArray(value) && Number(searchParams.get("page") ?? 1) > 1 ? [] : value);
}

export function finderOf(find: (world: WakeWorld) => Promise<number>) {
	return async (scene: Scene) => {
		const lines: string[] = [];
		const outputs: string[] = [];
		const waits: number[] = [];
		const code = await find({
			env: { GITHUB_EVENT_NAME: scene.event.name, GITHUB_REPOSITORY: REPOSITORY, ...scene.env },
			readEvent: () => scene.event.payload,
			readRule: () => scene.rule ?? '{"merge":"owner"}',
			fetch: async (url) => answerOfGitHub(url, scene.github ?? {}),
			now: () => NOW,
			sleep: async (ms) => {
				waits.push(ms);
			},
			log: (line) => {
				lines.push(line);
			},
			output: (line) => {
				outputs.push(line);
			},
		});
		const wakes: Wake[] = JSON.parse(outputs[0]?.replace(/^wakes=/, "") ?? "[]");
		const heard = wakes.map((wake) => `${wake.body.event} -> ${wake.body.recipient || "default"}`);
		return { code, lines, outputs, waits, wakes, heard };
	};
}
