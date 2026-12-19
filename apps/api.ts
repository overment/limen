import { errorOfATimeLimit } from "../host/exec.ts";

export const GITHUB_API = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";

type ApiAnswer = { readonly status: number; readonly body: unknown };

function apiHeaders(bearer?: string): Record<string, string> {
	const headers: Record<string, string> = {
		accept: "application/vnd.github+json",
		"x-github-api-version": GITHUB_API_VERSION,
	};
	if (bearer !== undefined) {
		headers.authorization = `Bearer ${bearer}`;
	}
	return headers;
}

async function answerOf(response: Response): Promise<ApiAnswer> {
	const text = await response.text();
	try {
		return { status: response.status, body: JSON.parse(text) };
	} catch {
		return { status: response.status, body: undefined };
	}
}

export const GITHUB_ANSWERS_WITHIN_MS = 30_000;
const MS_IN_A_SECOND = 1000;
const NAME_OF_THE_ERROR_OF_A_TIME_LIMIT = "TimeoutError";

type Ask = {
	readonly what: string;
	readonly bearer?: string | undefined;
	readonly method?: "POST";
	readonly json?: unknown;
	readonly answersWithinMs?: number | undefined;
};

const endedByTheTimeLimit = (error: unknown) =>
	error instanceof Error && error.name === NAME_OF_THE_ERROR_OF_A_TIME_LIMIT;

export async function askGitHub(url: string, ask: Ask): Promise<ApiAnswer> {
	const withinMs = ask.answersWithinMs ?? GITHUB_ANSWERS_WITHIN_MS;
	const sendsJson = ask.json !== undefined;
	try {
		const response = await fetch(url, {
			...(ask.method === undefined ? {} : { method: ask.method }),
			headers: { ...apiHeaders(ask.bearer), ...(sendsJson ? { "content-type": "application/json" } : {}) },
			...(sendsJson ? { body: JSON.stringify(ask.json) } : {}),
			signal: AbortSignal.timeout(withinMs),
		});
		return await answerOf(response);
	} catch (error) {
		if (!endedByTheTimeLimit(error)) {
			throw error;
		}
		const within = `${withinMs / MS_IN_A_SECOND} s`;
		throw errorOfATimeLimit(`${ask.what} timed out: GitHub did not answer within ${within}, so Limen ended it.`);
	}
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function refusal(what: string, answer: ApiAnswer): Error {
	const message = isRecord(answer.body) && typeof answer.body.message === "string" ? `: ${answer.body.message}` : "";
	return new Error(`GitHub answered ${answer.status} to ${what}${message}.`);
}
