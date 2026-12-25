import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const OLDEST_NODE = 20;
if (Number(process.versions.node.split(".")[0]) < OLDEST_NODE) {
	console.log(`limen-wake needs Node ${OLDEST_NODE} or later, and this runner has Node ${process.versions.node}.`);
	process.exit(1);
}

export const NAMES = {
	needsOwnerLabel: "needs-owner",
	branchPrefix: "run/",
	questionLine: "<!-- limen-owner-needed -->",
};

export const WAKES = {
	"issue.needs-owner": { status: "blocked", handoff: "Read the last comment on the issue, then answer on the issue." },
	"pull-request.landed": { status: "landed", handoff: "Nothing is left for this issue." },
};

export const TRIES = 3;
export const FIRST_WAIT_BETWEEN_TRIES_MS = 2000;
export const MOST_MS_OF_ONE_REQUEST = 10_000;
export const READS_FOR_A_QUESTION = 7;
export const WAIT_BETWEEN_READS_FOR_A_QUESTION_MS = 5000;
export const MOST_MS_FROM_A_QUESTION_TO_ITS_LABEL = 5 * 60_000;
const MOST_CHARACTERS_OF_A_REASON = 200;
const ITEMS_ON_ONE_PAGE = 100;
const GITHUB_API_WHEN_NONE_IS_NAMED = "https://api.github.com";
const FINISH_EVENT_START = "limen-wake-";
const AUTH_FORM = /^Bearer [A-Za-z0-9\-._~+/]+=*$/;
const BRANCH_OF_A_RUN = new RegExp(`^${NAMES.branchPrefix}(\\d+)$`);
const NO_QUESTION_OF_LIMEN = "The label needs-owner was added, and no comment of Limen says why.";
const ANSWERS_TRIED_AGAIN = [408, 429];
const ARGUMENT_THAT_NAMES_THE_AUTHOR = "author";

const say = (world, line) => world.log(`limen-wake: ${line}`);

function problemOfTheAddress(value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		return "is not a URL";
	}
	if (url.protocol !== "https:") {
		return "is not HTTPS";
	}
	if (url.username || url.password) {
		return "holds a user or a password";
	}
	return value.includes("#") ? "holds a fragment" : undefined;
}

function botOf(env) {
	const url = env.LIMEN_WAKE_AUTHOR_URL ?? "";
	const auth = env.LIMEN_WAKE_AUTHOR_AUTH ?? "";
	if (url || auth) {
		return { url, auth, suffix: `_${env.LIMEN_WAKE_AUTHOR}`, whose: "the bot of the author of the issue" };
	}
	return {
		url: env.LIMEN_WAKE_URL ?? "",
		auth: env.LIMEN_WAKE_AUTH ?? "",
		suffix: "",
		whose: "the default bot",
	};
}

export function targetOf(env) {
	const { url, auth, suffix, whose } = botOf(env);
	if (!url && !auth) {
		return { kind: "not-configured" };
	}
	const problem = url ? problemOfTheAddress(url) : "is not set";
	if (problem) {
		return { kind: "wrong", problem: `the secret LIMEN_WAKE_URL${suffix} ${problem}` };
	}
	if (!AUTH_FORM.test(auth)) {
		const form = "`Bearer ` and a token of A-Z a-z 0-9 - . _ ~ + /, with optional = at its end";
		return { kind: "wrong", problem: `the secret LIMEN_WAKE_AUTH${suffix} is not ${form}` };
	}
	if (!/^\d+$/.test(env.GITHUB_RUN_ID ?? "")) {
		return { kind: "wrong", problem: "GITHUB_RUN_ID is not set, so the wake would have no finishEvent" };
	}
	return { kind: "ready", url, auth, whose, finishEvent: `${FINISH_EVENT_START}${env.GITHUB_RUN_ID}` };
}

const asksTheOwner = (body) => body.split("\n").some((line) => line.trim() === NAMES.questionLine);

function withoutMarks(line) {
	const trimmed = line.trim();
	const hidden = trimmed.startsWith("<!--") || /^([-*_])\1{2,}$/.test(trimmed) || /^>\s*\[!\w+\]$/.test(trimmed);
	if (hidden) {
		return "";
	}
	return trimmed
		.replace(/^(>\s*)+/, "")
		.replace(/^#{1,6}\s+/, "")
		.replace(/^([-*+]|\d+\.)\s+/, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<[^>]*>/g, "")
		.replace(/\*\*|__|~~|`|\*/g, "")
		.trim();
}

export function firstTextLine(body) {
	const line = body.split("\n").map(withoutMarks).find(Boolean) ?? "";
	return Array.from(line).slice(0, MOST_CHARACTERS_OF_A_REASON).join("");
}

function githubOf(world, repository) {
	const base = (world.env.GITHUB_API_URL || GITHUB_API_WHEN_NONE_IS_NAMED).replace(/\/+$/, "");
	const token = world.env.GITHUB_TOKEN;
	const headers = {
		accept: "application/vnd.github+json",
		"user-agent": "limen-wake",
		...(token ? { authorization: `Bearer ${token}` } : {}),
	};
	return async (path) => {
		const signal = AbortSignal.timeout(MOST_MS_OF_ONE_REQUEST);
		const answer = await world.fetch(`${base}/repos/${repository}/${path}`, { headers, signal });
		if (!answer.ok) {
			throw new Error(`GitHub answered HTTP ${answer.status} to the read of ${path}`);
		}
		return answer.json();
	};
}

async function commentsOf(github, issue) {
	const comments = [];
	for (let page = 1; ; page += 1) {
		const items = await github(`issues/${issue}/comments?per_page=${ITEMS_ON_ONE_PAGE}&page=${page}`);
		comments.push(...items);
		if (items.length < ITEMS_ON_ONE_PAGE) {
			break;
		}
	}
	return comments.map((comment) => ({
		body: comment.body ?? "",
		at: Date.parse(comment.created_at),
		byAnApp: comment.user?.type === "Bot",
	}));
}

const issueWake = (event, issue, reason) => ({
	event,
	issue: issue.number,
	title: issue.title,
	author: issue.user?.login ?? "",
	reason,
	url: issue.html_url,
});

async function questionOf(world, github, issue) {
	const notBefore = (Date.parse(issue.updated_at ?? "") || 0) - MOST_MS_FROM_A_QUESTION_TO_ITS_LABEL;
	for (let read = 1; read <= READS_FOR_A_QUESTION; read += 1) {
		const comments = await commentsOf(github, issue.number);
		const question = comments.findLast((each) => each.byAnApp && asksTheOwner(each.body) && each.at >= notBefore);
		if (question) {
			return question;
		}
		if (read < READS_FOR_A_QUESTION) {
			await world.sleep(WAIT_BETWEEN_READS_FOR_A_QUESTION_MS);
		}
	}
	return undefined;
}

async function needsOwner(world, github, issue) {
	const question = await questionOf(world, github, issue);
	const reason = question ? firstTextLine(question.body) : NO_QUESTION_OF_LIMEN;
	return { wake: issueWake("issue.needs-owner", issue, reason) };
}

async function landed(github, event, repository) {
	const pull = event.pull_request ?? {};
	const [, number] = BRANCH_OF_A_RUN.exec(pull.head?.ref ?? "") ?? [];
	if (!pull.merged) {
		return { why: "the pull request closed with no merge" };
	}
	if (number === undefined || pull.head?.repo?.full_name !== repository) {
		return { why: "the pull request is not from a branch of a run of this repository" };
	}
	return { pull, issue: await github(`issues/${number}`) };
}

async function subjectOf(world, github, event) {
	if (event.repository?.visibility !== "private" || event.repository.private !== true) {
		return { why: "only a private repository may wake a bot" };
	}
	const name = world.env.GITHUB_EVENT_NAME;
	const added = name === "issues" && event.action === "labeled" ? event.label?.name : undefined;
	if (added === NAMES.needsOwnerLabel) {
		return { issue: event.issue };
	}
	if (name === "pull_request_target" && event.action === "closed") {
		return landed(github, event, event.repository.full_name);
	}
	return { why: `the event ${name} ${event.action ?? ""} wakes nobody` };
}

async function wakeOf(world, event) {
	const github = githubOf(world, event.repository?.full_name ?? "");
	const { why, issue, pull } = await subjectOf(world, github, event);
	if (why) {
		return { why };
	}
	if (pull) {
		return { wake: { ...issueWake("pull-request.landed", issue, pull.title), url: pull.html_url } };
	}
	return needsOwner(world, github, issue);
}

export function bodyOf(wake, repository, finishEvent) {
	const { status, handoff } = WAKES[wake.event];
	return {
		event: wake.event,
		status,
		job: wake.title,
		title: wake.title,
		jobId: `${repository}#${wake.issue}`,
		plant: repository,
		branch: `${NAMES.branchPrefix}${wake.issue}`,
		author: wake.author,
		reason: wake.reason,
		handoff,
		url: wake.url,
		finishEvent,
	};
}

function noAnswerIn(error) {
	if (error?.name === "TimeoutError") {
		return `no answer in ${MOST_MS_OF_ONE_REQUEST / 1000} seconds`;
	}
	const code = error?.cause?.code;
	return `no answer (${typeof code === "string" ? code : "the connection failed"})`;
}

async function tryOnce(world, target, body) {
	try {
		const answer = await world.fetch(target.url, {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(MOST_MS_OF_ONE_REQUEST),
			headers: {
				"content-type": "application/json",
				authorization: target.auth,
				"idempotency-key": target.finishEvent,
				"user-agent": "limen-wake",
			},
			body,
		});
		await answer.body?.cancel();
		const { status } = answer;
		const again = ANSWERS_TRIED_AGAIN.includes(status) || status >= 500;
		return { shown: `HTTP ${status}`, accepted: status >= 200 && status < 300, again };
	} catch (error) {
		return { shown: noAnswerIn(error), accepted: false, again: true };
	}
}

async function send(world, target, wake, repository) {
	const body = JSON.stringify(bodyOf(wake, repository, target.finishEvent));
	const what = `${wake.event} for ${repository}#${wake.issue}`;
	say(world, `${what} goes to ${target.whose}`);
	for (let tried = 1; tried <= TRIES; tried += 1) {
		const answer = await tryOnce(world, target, body);
		say(world, `${what}, ${target.finishEvent}: ${answer.shown}, try ${tried} of ${TRIES}`);
		if (answer.accepted) {
			say(world, "the bot accepted the request; that does not prove that a bot woke");
			return 0;
		}
		if (!answer.again || tried === TRIES) {
			say(world, `the wake failed; "Re-run" of this workflow run sends it again`);
			return 1;
		}
		await world.sleep(FIRST_WAIT_BETWEEN_TRIES_MS * 2 ** (tried - 1));
	}
	return 1;
}

export async function nameTheAuthor(world) {
	try {
		const event = world.readEvent();
		const github = githubOf(world, event.repository?.full_name ?? "");
		const { issue } = await subjectOf(world, github, event);
		if (issue?.user?.type === "User" && Number.isSafeInteger(issue.user.id)) {
			world.output(`id=${issue.user.id}`);
		}
		return 0;
	} catch (error) {
		say(world, `the author of the issue is not known: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

export async function wake(world) {
	const target = targetOf(world.env);
	if (target.kind === "not-configured") {
		say(world, "not configured: no secrets of a bot are set for this author or for everybody, so nothing was sent");
		return 0;
	}
	if (target.kind === "wrong") {
		say(world, `${target.problem}; nothing was sent`);
		return 1;
	}
	let event;
	let found;
	try {
		event = world.readEvent();
		found = await wakeOf(world, event);
	} catch (error) {
		say(world, `a read failed, so nothing was sent: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	if (!found.wake) {
		say(world, `nothing to send: ${found.why}`);
		return 0;
	}
	return send(world, target, found.wake, event.repository.full_name);
}

const startedAsAProgram = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (startedAsAProgram) {
	const act = process.argv[2] === ARGUMENT_THAT_NAMES_THE_AUTHOR ? nameTheAuthor : wake;
	process.exitCode = await act({
		env: process.env,
		readEvent: () => JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8")),
		fetch: globalThis.fetch,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		log: (line) => console.log(line),
		output: (line) => appendFileSync(process.env.GITHUB_OUTPUT ?? "", `${line}\n`),
	});
}
