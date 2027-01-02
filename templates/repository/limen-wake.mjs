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
	markStart: "<!-- limen-run ",
	reviewer: "reviewer",
	approve: "approve",
	ruleFile: ".github/limen.json",
	mergeByAPerson: "owner",
	limen: "limen",
};

const ASK_YOUR_PERSON = "If only your person can decide, ask them.";
const ANSWER_ONLY_WHEN_IT_HELPS = "Comment only with an answer or a question that you need. Do not confirm or thank.";
export const WAKES = {
	"needs-owner": {
		status: "blocked",
		handoff: `Read the last comment on the issue, then answer on the issue. ${ASK_YOUR_PERSON}`,
	},
	approved: {
		status: "waiting",
		handoff: `Check that the approval is for the newest commit and that its checks passed. Merge it only if your person lets you. ${ASK_YOUR_PERSON}`,
	},
	landed: {
		status: "landed",
		handoff:
			"Verify the merge. Stay quiet unless the last review has worthwhile follow-ups. Check for duplicates. Open a separate issue only with your person's permission. Otherwise, ask your person.",
	},
	assigned: { status: "assigned", handoff: `This work is yours now. Read it and move it on. ${ASK_YOUR_PERSON}` },
	"review-requested": { status: "waiting", handoff: `Review the pull request. ${ASK_YOUR_PERSON}` },
	mentioned: { status: "asked", handoff: `Somebody needs you here. ${ANSWER_ONLY_WHEN_IT_HELPS} ${ASK_YOUR_PERSON}` },
	commented: { status: "comment", handoff: `Somebody commented on your work. ${ANSWER_ONLY_WHEN_IT_HELPS}` },
	reviewed: {
		status: "comment",
		handoff: `Somebody reviewed your work. Act on it if it asks for something. ${ASK_YOUR_PERSON}`,
	},
};

const FOR_THE_CREATOR = {
	"needs-owner":
		"Your person opened this issue, and somebody else is assigned to it. They answer. Only tell your person, and do not comment.",
	landed: "Your person opened this issue, and its pull request is merged. Only tell your person.",
};

export const TRIES = 3;
export const FIRST_WAIT_BETWEEN_TRIES_MS = 2000;
export const MOST_MS_OF_ONE_REQUEST = 10_000;
export const READS_FOR_A_QUESTION = 7;
export const WAIT_BETWEEN_READS_FOR_A_QUESTION_MS = 5000;
export const MOST_MS_FROM_A_QUESTION_TO_ITS_LABEL = 5 * 60_000;
const HOUR_MS = 3_600_000;
export const MS_BETWEEN_TWO_PASSES = 4 * HOUR_MS;
export const PASSES_IN_A_DAY = 6;
export const MOST_COMMENTS_IN_AN_HOUR = 12;
const MOST_PEOPLE_MENTIONED = 10;
const MOST_WAKES = 100;
const MOST_CHARACTERS_OF_A_REASON = 200;
const ITEMS_ON_ONE_PAGE = 100;
const GITHUB_API_WHEN_NONE_IS_NAMED = "https://api.github.com";
const FINISH_EVENT_START = "limen-wake-";
const NOBODY = 0;
const AUTH_FORM = /^Bearer [A-Za-z0-9\-._~+/]+=*$/;
const BRANCH_OF_A_RUN = new RegExp(`^${NAMES.branchPrefix}(\\d+)$`);
const MENTION = /(?<![\w`./@-])@([a-z\d](?:[a-z\d]|[-_](?=[a-z\d])){0,38})(?![\w/-])/gi;
const NO_QUESTION_OF_LIMEN = "The label needs-owner was added, and no comment of Limen says why.";
const ANSWERS_TRIED_AGAIN = [408, 429];

const say = (world, line) => world.log(`limen-wake: ${line}`);
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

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

const wordsOfTheWriter = (body) =>
	body
		.replace(/<!--[\s\S]*?(-->|$)/g, "")
		.replace(/^ {0,3}(```|~~~)[\s\S]*?(^ {0,3}\1.*$|(?![\s\S]))/gm, "")
		.replace(/`[^`\n]*`/g, "")
		.replace(/^\s*>.*$/gm, "");

export function mentionsIn(body) {
	const found = [...wordsOfTheWriter(body ?? "").matchAll(MENTION)].map(([, login]) => login.toLowerCase());
	return [...new Set(found)].filter((login) => login !== NAMES.limen);
}

function githubOf(world, repository) {
	const base = (world.env.GITHUB_API_URL || GITHUB_API_WHEN_NONE_IS_NAMED).replace(/\/+$/, "");
	const token = world.env.GITHUB_TOKEN;
	const headers = {
		accept: "application/vnd.github+json",
		"user-agent": "limen-wake",
		...(token ? { authorization: `Bearer ${token}` } : {}),
	};
	const read = async (path, whenMissing) => {
		const signal = AbortSignal.timeout(MOST_MS_OF_ONE_REQUEST);
		const answer = await world.fetch(`${base}/repos/${repository}${path ? `/${path}` : ""}`, { headers, signal });
		if (answer.status === 404 && whenMissing !== undefined) {
			return whenMissing;
		}
		if (!answer.ok) {
			throw new Error(`GitHub answered HTTP ${answer.status} to the read of ${path || repository}`);
		}
		return answer.json();
	};
	const all = async (path) => {
		const items = [];
		for (let page = 1; ; page += 1) {
			const next = await read(`${path}${path.includes("?") ? "&" : "?"}per_page=${ITEMS_ON_ONE_PAGE}&page=${page}`);
			items.push(...next);
			if (next.length < ITEMS_ON_ONE_PAGE) {
				return items;
			}
		}
	};
	return { repository, read, all };
}

const isAPerson = (user) => user?.type === "User" && Number.isSafeInteger(user.id) && user.id > 0;
const people = (users) => (users ?? []).filter(isAPerson).map(({ login, id }) => ({ login, id }));
const except = (persons, actor) => persons.filter((person) => person.id !== actor?.id);

const creatorOf = (item) => people([item.user]);

function ownersOf(item) {
	const assigned = people(item.assignees);
	return assigned.length ? assigned : creatorOf(item);
}

async function peopleMentioned(github, logins) {
	const answers = [];
	for (const login of logins.slice(0, MOST_PEOPLE_MENTIONED)) {
		answers.push(await github.read(`collaborators/${login}/permission`, {}));
	}
	return people(answers.filter((answer) => (answer.permission ?? "none") !== "none").map((answer) => answer.user));
}

const issueOfTheRun = (pull, repository) =>
	pull.head?.repo?.full_name === repository ? BRANCH_OF_A_RUN.exec(pull.head?.ref ?? "")?.[1] : undefined;

async function workOf(github, item) {
	if (!item.pull_request && !item.head) {
		const { number, title, html_url: url } = item;
		return { kind: "issue", number, title, url, owners: ownersOf(item), creator: creatorOf(item) };
	}
	const pull = item.head ? item : await github.read(`pulls/${item.number}`);
	const number = issueOfTheRun(pull, github.repository);
	const issue = number === undefined ? undefined : await github.read(`issues/${number}`);
	const about = { kind: "pull-request", pull, url: pull.html_url };
	return issue
		? { ...about, number: issue.number, title: issue.title, owners: ownersOf(issue), creator: creatorOf(issue) }
		: { ...about, number: pull.number, title: pull.title, branch: pull.head?.ref, owners: ownersOf(pull), creator: [] };
}

function wakeFor(work, what, person, { from, reason, url, reminder, handoff = WAKES[what].handoff }) {
	const { status } = WAKES[what];
	return {
		to: person?.id ?? NOBODY,
		name: `${what} #${work.number} for ${person?.login ?? "the default bot"}`,
		key: [person?.id, ...(reminder ? [work.number, what] : [])]
			.filter(Boolean)
			.map((part) => `-${part}`)
			.join(""),
		body: {
			event: `${work.kind}.${what}`,
			status,
			job: work.title,
			title: work.title,
			jobId: work.number,
			branch: work.branch ?? `${NAMES.branchPrefix}${work.number}`,
			recipient: person?.login ?? "",
			from: from?.login ?? "",
			reason,
			handoff,
			url: url ?? work.url,
			reminder: reminder === true,
		},
	};
}

const toOwners = (work, what, facts) =>
	(work.owners.length ? work.owners : [undefined]).map((person) => wakeFor(work, what, person, facts));

function toOwnersAndTheCreator(work, what, facts) {
	const creator = work.creator.filter((person) => !work.owners.some(({ id }) => id === person.id));
	const forTheCreator = { ...facts, handoff: FOR_THE_CREATOR[what] };
	return [...toOwners(work, what, facts), ...creator.map((person) => wakeFor(work, what, person, forTheCreator))];
}

const asksAPerson = (body) => body.split("\n").some((line) => line.trim() === NAMES.questionLine);
const byAnApp = (item) => item.user?.type === "Bot";
const questionsIn = (comments) => comments.filter((each) => byAnApp(each) && asksAPerson(each.body ?? ""));

async function needsOwner(world, github, issue) {
	const notBefore = (Date.parse(issue.updated_at ?? "") || 0) - MOST_MS_FROM_A_QUESTION_TO_ITS_LABEL;
	let question;
	for (let read = 1; read <= READS_FOR_A_QUESTION && !question; read += 1) {
		if (read > 1) {
			await world.sleep(WAIT_BETWEEN_READS_FOR_A_QUESTION_MS);
		}
		const comments = await github.all(`issues/${issue.number}/comments`);
		question = questionsIn(comments).findLast((each) => Date.parse(each.created_at) >= notBefore);
	}
	const reason = question ? firstTextLine(question.body) : NO_QUESTION_OF_LIMEN;
	return toOwnersAndTheCreator(await workOf(github, issue), "needs-owner", { reason });
}

async function landed(github, pull) {
	if (!pull.merged || issueOfTheRun(pull, github.repository) === undefined) {
		return [];
	}
	return toOwnersAndTheCreator(await workOf(github, pull), "landed", { reason: pull.title });
}

function markIn(body) {
	const line = body.split("\n").find((each) => each.startsWith(NAMES.markStart) && each.endsWith(" -->"));
	try {
		return line ? JSON.parse(line.slice(NAMES.markStart.length, -" -->".length)) : undefined;
	} catch {
		return undefined;
	}
}

function aPersonMerges(world) {
	try {
		return JSON.parse(world.readRule()).merge === NAMES.mergeByAPerson;
	} catch {
		return false;
	}
}

async function approved(world, github, issue, comment) {
	const mark = markIn(comment.body ?? "");
	if (mark?.role !== NAMES.reviewer || mark.outcome !== NAMES.approve || !aPersonMerges(world)) {
		return [];
	}
	const [owner] = github.repository.split("/");
	const [pull] = await github.read(`pulls?state=open&head=${owner}:${NAMES.branchPrefix}${issue.number}`);
	return pull ? toOwners(await workOf(github, pull), "approved", { reason: pull.title }) : [];
}

function lineThatNames(body, login) {
	const line = body.split("\n").find((each) => mentionsIn(each).includes(login.toLowerCase()));
	return firstTextLine(line ?? body);
}

async function mentioned(github, work, { body, before, actor, url }) {
	const known = mentionsIn(before);
	const logins = mentionsIn(body).filter((login) => !known.includes(login) && login !== actor?.login?.toLowerCase());
	const persons = except(await peopleMentioned(github, logins), actor);
	return persons.map((person) =>
		wakeFor(work, "mentioned", person, { from: actor, reason: lineThatNames(body, person.login), url }),
	);
}

async function tooManyComments(world, github, { number, head, pull_request }) {
	const since = new Date(world.now() - HOUR_MS).toISOString();
	const words = await github.all(`issues/${number}/comments?since=${since}`);
	if (head ?? pull_request) {
		const reviews = await github.all(`pulls/${number}/reviews`);
		words.push(...(await github.all(`pulls/${number}/comments?since=${since}`)));
		words.push(...reviews.filter((each) => Date.parse(each.submitted_at) >= Date.parse(since)));
	}
	return words.filter((each) => !byAnApp(each)).length > MOST_COMMENTS_IN_AN_HOUR;
}

async function said(world, github, item, what, words) {
	if (await tooManyComments(world, github, item)) {
		say(
			world,
			`#${item.number} has more than ${MOST_COMMENTS_IN_AN_HOUR} comments in an hour, so its comments wake nobody`,
		);
		return [];
	}
	const work = await workOf(github, item);
	const named = await mentioned(github, work, words);
	if (words.before !== undefined) {
		return named;
	}
	const facts = { from: words.actor, reason: firstTextLine(words.body), url: words.url };
	const others = except(work.owners, words.actor).filter((person) => !named.some(({ to }) => to === person.id));
	const owners = work.owners.length ? others : [undefined];
	return [...named, ...owners.map((person) => wakeFor(work, what, person, facts))];
}

const wordsOf = (event, { body, html_url }) => ({
	body: body ?? "",
	before: event.action === "edited" ? (event.changes?.body?.from ?? body ?? "") : undefined,
	actor: event.sender,
	url: html_url,
});

async function given(github, item, what, person, actor) {
	const work = await workOf(github, item);
	const facts = { from: actor, reason: item.title };
	return except(people([person]), actor).map((each) => wakeFor(work, what, each, facts));
}

async function issueEvent(world, github, event) {
	const { action, issue } = event;
	if (action === "labeled") {
		return event.label?.name === NAMES.needsOwnerLabel ? needsOwner(world, github, issue) : [];
	}
	if (action === "assigned") {
		return given(github, issue, "assigned", event.assignee, event.sender);
	}
	return isAPerson(issue.user) ? mentioned(github, await workOf(github, issue), wordsOf(event, issue)) : [];
}

async function pullEvent(_world, github, event) {
	const { action, pull_request: pull } = event;
	if (action === "closed") {
		return landed(github, pull);
	}
	if (action === "assigned") {
		return given(github, pull, "assigned", event.assignee, event.sender);
	}
	if (action === "review_requested") {
		return given(github, pull, "review-requested", event.requested_reviewer, event.sender);
	}
	return isAPerson(pull.user) ? mentioned(github, await workOf(github, pull), wordsOf(event, pull)) : [];
}

function commentEvent(world, github, event) {
	const { action, issue, comment } = event;
	if (byAnApp(comment)) {
		return action === "created" ? approved(world, github, issue, comment) : [];
	}
	return said(world, github, issue, "commented", wordsOf(event, comment));
}

async function reviewEvent(world, github, event) {
	const { pull: number, review: id } = event.inputs ?? {};
	if (!/^\d+$/.test(number ?? "") || !/^\d+$/.test(id ?? "")) {
		throw new Error("the inputs name no review");
	}
	const pull = await github.read(`pulls/${number}`);
	const review = await github.read(`pulls/${number}/reviews/${id}`);
	const lines = await github.all(`pulls/${number}/reviews/${id}/comments`);
	const body = [review.body, ...lines.map((each) => each.body)].filter(Boolean).join("\n");
	if (!body && review.state === "COMMENTED") {
		return [];
	}
	const words = {
		body: body || `The review says ${review.state.toLowerCase()}.`,
		actor: review.user,
		url: review.html_url,
	};
	return said(world, github, pull, "reviewed", words);
}

export function isDue(since, now) {
	const passes = Math.floor((now - since) / MS_BETWEEN_TWO_PASSES);
	return passes === 1 || (passes > 0 && passes % PASSES_IN_A_DAY === 0);
}

async function approvalThatWaits(github, pull) {
	const reviews = (await github.all(`pulls/${pull.number}/reviews`)).filter(
		(each) => byAnApp(each) && ["APPROVED", "CHANGES_REQUESTED"].includes(each.state),
	);
	const last = reviews.at(-1);
	return last?.state === "APPROVED" && last.commit_id === pull.head.sha ? Date.parse(last.submitted_at) : undefined;
}

async function reminders(world, github) {
	const wakes = [];
	const now = world.now();
	for (const issue of await github.all(`issues?state=open&labels=${NAMES.needsOwnerLabel}`)) {
		const question = questionsIn(await github.all(`issues/${issue.number}/comments`)).at(-1);
		const since = Date.parse(question?.created_at ?? issue.updated_at);
		if (!issue.pull_request && isDue(since, now)) {
			const reason = question ? firstTextLine(question.body) : NO_QUESTION_OF_LIMEN;
			wakes.push(...toOwners(await workOf(github, issue), "needs-owner", { reason, reminder: true }));
		}
	}
	const pulls = aPersonMerges(world) ? await github.all("pulls?state=open") : [];
	for (const pull of pulls.filter((each) => !each.draft && issueOfTheRun(each, github.repository) !== undefined)) {
		const since = await approvalThatWaits(github, pull);
		if (since !== undefined && isDue(since, now)) {
			wakes.push(...toOwners(await workOf(github, pull), "approved", { reason: pull.title, reminder: true }));
		}
	}
	return wakes;
}

const READERS = {
	issues: issueEvent,
	issue_comment: commentEvent,
	pull_request_target: pullEvent,
	workflow_dispatch: reviewEvent,
	schedule: reminders,
};

export async function find(world) {
	try {
		const event = world.readEvent();
		const github = githubOf(world, event.repository?.full_name ?? world.env.GITHUB_REPOSITORY ?? "");
		const name = world.env.GITHUB_EVENT_NAME;
		const reads = Object.hasOwn(READERS, name) ? READERS[name] : undefined;
		const startsWithNoFacts = name === "schedule" || name === "workflow_dispatch";
		const repository = startsWithNoFacts ? await github.read("") : event.repository;
		if (!reads || repository?.visibility !== "private" || repository.private !== true) {
			say(world, reads ? "only a private repository may wake a bot" : `the event ${name} wakes nobody`);
			world.output("wakes=[]");
			return 0;
		}
		const wakes = (await reads(world, github, event)).slice(0, MOST_WAKES);
		const complete = wakes.map((wake) => ({
			...wake,
			body: { ...wake.body, jobId: `${github.repository}#${wake.body.jobId}`, plant: github.repository },
		}));
		world.output(`wakes=${JSON.stringify(complete)}`);
		say(world, wakes.length ? wakes.map((wake) => wake.name).join("; ") : "nobody waits for this event");
		return 0;
	} catch (error) {
		say(world, `a read failed, so nobody is woken: ${messageOf(error)}`);
		return 1;
	}
}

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

function botOf(env, to) {
	const url = env.LIMEN_WAKE_PERSON_URL ?? "";
	const auth = env.LIMEN_WAKE_PERSON_AUTH ?? "";
	if (to !== NOBODY && (url || auth)) {
		return { url, auth, suffix: `_${to}`, whose: "the bot of this person" };
	}
	return { url: env.LIMEN_WAKE_URL ?? "", auth: env.LIMEN_WAKE_AUTH ?? "", suffix: "", whose: "the default bot" };
}

export function targetOf(env, { to, key }) {
	const { url, auth, suffix, whose } = botOf(env, to);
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
	return { kind: "ready", url, auth, whose, finishEvent: `${FINISH_EVENT_START}${env.GITHUB_RUN_ID}${key}` };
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

export async function send(world) {
	const wake = JSON.parse(world.env.LIMEN_WAKE ?? "null");
	if (!wake?.body) {
		say(world, "no wake was given; nothing was sent");
		return 1;
	}
	const target = targetOf(world.env, wake);
	if (target.kind === "not-configured") {
		say(world, "not configured: no secrets of a bot are set for this person or for everybody, so nothing was sent");
		return 0;
	}
	if (target.kind === "wrong") {
		say(world, `${target.problem}; nothing was sent`);
		return 1;
	}
	const body = JSON.stringify({ ...wake.body, finishEvent: target.finishEvent });
	const what = `${wake.body.event} for ${wake.body.jobId}`;
	say(world, `${what} goes to ${target.whose}`);
	for (let tried = 1; ; tried += 1) {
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
}

const startedAsAProgram = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (startedAsAProgram) {
	const act = { find, send }[process.argv[2]];
	if (!act) {
		console.log("Usage: node limen-wake.mjs find | send");
		process.exit(2);
	}
	process.exitCode = await act({
		env: process.env,
		readEvent: () => JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8")),
		readRule: () => readFileSync(NAMES.ruleFile, "utf8"),
		fetch: globalThis.fetch,
		now: Date.now,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		log: (line) => console.log(line),
		output: (line) => appendFileSync(process.env.GITHUB_OUTPUT ?? "", `${line}\n`),
	});
}
