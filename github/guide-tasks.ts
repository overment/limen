import { FULL_COMMIT } from "../host/build.ts";
import type { Exec } from "../host/exec.ts";
import { fieldsOf, loginOf, numberIn, readPages, textIn, textOrEmpty } from "./api-json.ts";
import { permissionsLookedUpOnce } from "./comments.ts";
import { hiddenDataIn, hiddenLine } from "./hidden-line.ts";
import { hasRunIdShape, KNOWLEDGE_MAINTENANCE_LABEL, sameName } from "./names.ts";
import { mayWrite } from "./triggers.ts";

export type AnsweredReports = { readonly readAt: string; readonly runs: readonly string[] };
export type GuideTask = {
	readonly number: number;
	readonly open: boolean;
	readonly title?: string;
	readonly answered?: AnsweredReports;
	readonly topic?: string;
};

const KIND_OF_THE_ANSWERED_LINE = "lessons";
const KIND_OF_THE_TOPIC_LINE = "upkeep";
const SCHEMA = 1;

export const answeredLine = (repository: string, { readAt, runs }: AnsweredReports) =>
	hiddenLine(KIND_OF_THE_ANSWERED_LINE, { schema: SCHEMA, repository, readAt, runs });

export const topicLine = (repository: string, topic: string) =>
	hiddenLine(KIND_OF_THE_TOPIC_LINE, { schema: SCHEMA, repository, topic });

function topicIn(text: string, repository: string): string | undefined {
	const data = hiddenDataIn(KIND_OF_THE_TOPIC_LINE, text);
	const isOurs = data?.schema === SCHEMA && data.repository === repository;
	return isOurs && typeof data.topic === "string" ? data.topic : undefined;
}

export function answeredIn(text: string, repository: string): AnsweredReports | undefined {
	const data = hiddenDataIn(KIND_OF_THE_ANSWERED_LINE, text);
	if (data?.schema !== SCHEMA || data.repository !== repository) {
		return undefined;
	}
	const { readAt, runs } = data;
	if (typeof readAt !== "string" || !FULL_COMMIT.test(readAt) || !Array.isArray(runs)) {
		return undefined;
	}
	const named = runs.filter((run): run is string => typeof run === "string" && hasRunIdShape(run));
	return named.length === runs.length ? { readAt, runs: named } : undefined;
}

export function readGuideTasks(gh: Exec, repository: string, markAuthor: string): GuideTask[] {
	const permissionOf = permissionsLookedUpOnce(gh, repository);
	const mayRecord = (login: string) => sameName(login, markAuthor) || mayWrite(permissionOf(login));
	const what = "a knowledge task";
	const query = `labels=${KNOWLEDGE_MAINTENANCE_LABEL}&state=all&per_page=100`;
	return readPages(gh, `repos/${repository}/issues?${query}`, "the knowledge tasks")
		.map((value) => fieldsOf(value, what))
		.filter((issue) => issue.pull_request === undefined)
		.map((issue) => {
			const task = { number: numberIn(issue, "number", what), open: textIn(issue, "state", what) === "open" };
			if (!mayRecord(loginOf(issue.user, `the author of ${what}`))) {
				return task;
			}
			const body = textOrEmpty(issue, "body");
			const answered = answeredIn(body, repository);
			const topic = topicIn(body, repository);
			const title = textIn(issue, "title", what);
			return { ...task, title, ...(answered ? { answered } : {}), ...(topic ? { topic } : {}) };
		});
}
