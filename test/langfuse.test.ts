import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { appendFileSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Worker } from "node:worker_threads";
import { isRecord } from "../apps/api.ts";
import {
	ENGINE_OUTPUT_FILE,
	LOCAL_RUN_FILE,
	LOCAL_SCOUT_USAGE_FILE,
	SANDBOX_SETTINGS_FILE,
	SCOUT_OFFER_FILE,
	TASK_FILE,
} from "../extension/record.ts";
import { commandEnvironment } from "../extension/sandbox-plan.ts";
import { readIssue } from "../github/read.ts";
import { savedFacts, startFacts } from "../host/attempt-facts.ts";
import { type Attempt, traceOf } from "../host/attempt-trace.ts";
import { configOfContent } from "../host/config.ts";
import { langfuseOf, type SendTrace } from "../host/langfuse.ts";
import { localRunsHere, readRunsFolder } from "../host/machine.ts";
import { piUsageIn } from "../host/pi-usage.ts";
import { isOver } from "../host/run-folder.ts";
import { settingsOf } from "../host/settings.ts";
import { hostsOfThisTick } from "../host/watch-hosts.ts";
import { anotherMachine, LONGER_THAN_THE_LEASE_MS, stopTheMachineAfter, theSameMachineAgain } from "./crash-world.ts";
import { runMarksOf } from "./fake-gh.ts";
import { closeIssue } from "./fake-gh-issues.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { listen, PATH, PROJECT, receiver, SECRET } from "./langfuse-receiver.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { reviewWorld } from "./review-world.ts";
import { moveToLegacyFolder, putRun } from "./runs-world.ts";
import { TEST_THAT_STARTS_PROCESSES, until } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA, FAKE_MODEL, minutesAgo, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const ISSUE = "private-issue";
const OUTPUT = "private-output";
const FAILURE = "private-error";
const PRIVATE_PATH = "/private-path/secret";
const NO_SECRETS = /private-key|private-token|ghp_[A-Za-z0-9]{20,}|BEGIN RSA PRIVATE KEY/;
const ATTEMPT: Attempt = {
	issue: 7,
	attempt: 2,
	role: "builder",
	machine: "worker",
	model: "fake/fake-model off",
	started: 1710000000000,
	endedAt: 1710000030000,
	outcome: "ready",
};

async function delivered(send: SendTrace, record: string, attempt = ATTEMPT) {
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	send(1, attempt, record, { offeredAt: performance.now(), settled: resolve });
	assert.equal(await promise, undefined);
}

function spanOf(body: string | undefined) {
	assert.ok(body);
	assert.doesNotMatch(body, NO_SECRETS);
	const { resourceSpans } = JSON.parse(body);
	assert.equal(resourceSpans.length, 1);
	const { scopeSpans } = resourceSpans[0];
	assert.equal(scopeSpans.length, 1);
	assert.equal(scopeSpans[0].spans.length, 1);
	const [span] = scopeSpans[0].spans;
	assert.match(span.traceId, /^[0-9a-f]{32}$/);
	assert.match(span.spanId, /^[0-9a-f]{16}$/);
	assert.equal(span.name, "limen.attempt");
	assert.equal(span.kind, 1);
	return span;
}

type Field = { key: string; value: { stringValue: string } | { intValue: string } };
const fieldsOf = (span: { attributes: Field[] }) =>
	Object.fromEntries(
		span.attributes.map(({ key, value }) => [key, "intValue" in value ? Number(value.intValue) : value.stringValue]),
	);
const PREFIX = "langfuse.trace.metadata.";
const diagnostics = (lines: string[]) => lines.filter((line) => line.startsWith("Langfuse"));

test("the repository ID and issue group hosts; a replay keeps both IDs and a retry or review changes them", () => {
	const first = spanOf(traceOf(1, ATTEMPT));
	const replay = spanOf(traceOf(1, { ...ATTEMPT, machine: "another", started: undefined, model: undefined }));
	const retry = spanOf(traceOf(1, { ...ATTEMPT, attempt: 3 }));
	const review = spanOf(traceOf(1, { ...ATTEMPT, role: "reviewer", outcome: "approve" }));
	const otherRepo = spanOf(traceOf(2, ATTEMPT));
	const otherIssue = spanOf(traceOf(1, { ...ATTEMPT, issue: 8 }));
	assert.equal(replay.traceId, first.traceId);
	assert.equal(replay.spanId, first.spanId);
	const distinct = [first, retry, review, otherRepo, otherIssue];
	assert.equal(new Set(distinct.map((span) => span.traceId)).size, distinct.length);
	assert.deepEqual(
		distinct.map((span) => fieldsOf(span)["session.id"]),
		["github:1:7", "github:1:7", "github:1:7", "github:2:7", "github:1:8"],
	);
	assert.equal(first.startTimeUnixNano, "1710000000000000000");
	assert.equal(first.endTimeUnixNano, "1710000030000000000");
	assert.equal(replay.startTimeUnixNano, replay.endTimeUnixNano);
	const bad = { ...ATTEMPT, outcome: ISSUE, machine: PRIVATE_PATH, model: `${PRIVATE_PATH} off` };
	const span = spanOf(traceOf(1, bad));
	assert.equal(fieldsOf(span)[`${PREFIX}outcome`], "unknown");
	assert.equal(span.status.code, 2);
});

test("one product groups two repositories without joining their issue sessions or changing trace IDs", async () => {
	const repositories = ["octo/Web", "octo/API", "rook/API"];
	const traceProjects = { "OCTO/web": "blue-sky", "octo/api": "blue-sky" };
	const world = watchWorld(repositories);
	const config = configOfContent(world.configFile, { repositories, traceProjects }, world.parts);
	assert.ok(typeof config !== "string", String(config));
	const flags = { machine: undefined, places: undefined };
	const settings = settingsOf(config, flags, world.parts);
	const { traceProjects: mapping, ...rest } = config;
	assert.deepEqual(settings, { ...settingsOf(rest, flags, world.parts), traceProjects: mapping });
	const parts = { ...world.parts, memory: new Map(), print: (line: string) => world.lines.push(line) };
	const hosts = await hostsOfThisTick(parts, settings, config.repositories, new Map(), []);
	assert.deepEqual([...hosts.keys()], repositories);
	const projects = repositories.map((repository, index) => {
		const host = hosts.get(repository);
		assert.ok(host && typeof host !== "string", String(host));
		world.githubOf(repository).addIssue({ number: 7, labels: ["run:mac"], body: "project: unrelated" });
		const read = readIssue(host.gh, repository, 7, host.markAuthor);
		const mark = { ...ATTEMPT, run: "example", state: "claimed", sawUpTo: 1, lastSeen: 1 } as const;
		const facts = startFacts({ host, read, runsHere: [] }, mark, {}, "prompt", "a".repeat(40));
		const { startFacts: start } = savedFacts(facts, repository);
		assert.deepEqual(start, facts);
		const measurement = {
			start,
			publisher: host.machine,
			workerOutcome: ATTEMPT.outcome,
			ownerHold: false,
			base: undefined,
			candidate: undefined,
			reviewedHead: undefined,
			branch: undefined,
			pullRequest: undefined,
			sandbox: host.sandbox.name,
		};
		const id = index + 1;
		const span = spanOf(traceOf(id, { ...ATTEMPT, repository, measurement }));
		assert.equal(span.traceId, spanOf(traceOf(id, ATTEMPT)).traceId);
		assert.equal(fieldsOf(span)["session.id"], `github:${id}:7`);
		assert.equal(fieldsOf(span)[`${PREFIX}repository`], repository);
		assert.equal(span.attributes.filter(({ key }: Field) => key === `${PREFIX}project`).length, 1);
		return fieldsOf(span)[`${PREFIX}project`];
	});
	assert.deepEqual(projects, ["blue-sky", "blue-sky", "rook/api"]);
});

test("only a complete host configuration enables export and none of it enters a sandbox command", async (t) => {
	const { posts, lines, environment, print } = await listen(t);
	const started = t.mock.fn();
	process.on("worker", started);
	t.after(() => process.off("worker", started));
	assert.equal(langfuseOf({}, print), undefined);
	assert.equal(
		langfuseOf({ OTEL_EXPORTER_OTLP_ENDPOINT: environment.LIMEN_LANGFUSE_TRACES_ENDPOINT }, print),
		undefined,
	);
	assert.deepEqual(lines, []);
	for (const endpoint of ["", `http://example.org/${ISSUE}`, `https://${SECRET}@example.org/`, PRIVATE_PATH]) {
		assert.equal(langfuseOf({ ...environment, LIMEN_LANGFUSE_TRACES_ENDPOINT: endpoint }, print), undefined);
	}
	await new Promise<void>((ready) => setImmediate(ready));
	assert.equal(started.mock.callCount(), 0);
	const exporter = langfuseOf(environment, print);
	assert.ok(exporter);
	t.after(exporter.stop);
	exporter.send(undefined, ATTEMPT);
	await until(() => lines.length === 5, "the missing repository ID drops the trace");
	assert.doesNotMatch(lines.join("\n"), /private-/);
	const plan = { path: "/bin", home: "/home", temp: "/tmp" };
	const command = commandEnvironment(plan, environment, "sandbox-exec", {});
	assert.doesNotMatch(JSON.stringify(command), /LANGFUSE|private-/);
	assert.deepEqual(posts, []);
	assert.equal(started.mock.callCount(), 1);
});

test("the receiver distinguishes direct work from an unused offer without inventing calls", async (t) => {
	const { exporter, posts } = await receiver(t);
	const record = tempFolderOfATest("private-scout-");
	for (const value of ["direct", "optional", "baseline", "guided", SECRET, "direct\noptional"]) {
		writeFileSync(join(record, SCOUT_OFFER_FILE), value);
		await delivered(exporter.send, record);
		const fields = fieldsOf(spanOf(posts.at(-1)?.body));
		assert.equal(fields[`${PREFIX}scoutOffer`], [SECRET, "direct\noptional"].includes(value) ? undefined : value);
		assert.equal(fields[`${PREFIX}localScouts`], undefined);
	}
});

test("a local receiver gets a guided scout, not a second generation for its request", async (t) => {
	const { exporter, posts } = await receiver(t);
	const record = tempFolderOfATest("private-scout-");
	const start = 1710000000100;
	const row = {
		start,
		end: start + 40,
		model: "local/model",
		reasoningEffort: "high",
		trial: "brief",
		variant: "guided",
		status: "complete",
		toolCalls: 0,
		input: 5,
		output: 3,
		cacheRead: 2,
		question: "Where?",
		report: "Here",
		metrics: {
			batch: 2,
			afterBatch: 1,
			repeatOf: 1,
			reason: "answer",
			sourceBytes: 4,
			reportBytes: 4,
			searchLimit: "none",
			tools: [],
			requests: [
				{
					start,
					end: start + 35,
					finish: "stop",
					queueMs: 1.5,
					tokens: { input: 5, output: 3, cacheRead: 2 },
					raw: SECRET,
				},
			],
		},
	};
	const outside = { ...row, start: 1, end: 2, output: 100 };
	writeFileSync(join(record, LOCAL_SCOUT_USAGE_FILE), `${JSON.stringify(outside)}\n${JSON.stringify(row)}\n`);
	await delivered(exporter.send, record);
	assert.equal(posts.length, 1);
	const body = posts[0]?.body;
	assert.ok(body);
	assert.doesNotMatch(body, NO_SECRETS);
	const { spans } = JSON.parse(body).resourceSpans[0].scopeSpans[0];
	assert.equal(spans.length, 3);
	const [lead, scout, turn] = spans;
	assert.equal(fieldsOf(lead)[`${PREFIX}localScouts`], 1);
	assert.equal(fieldsOf(lead)[`${PREFIX}localOutputTokens`], 3);
	assert.equal(scout.parentSpanId, lead.spanId);
	assert.equal(turn.parentSpanId, scout.spanId);
	const meta = "langfuse.observation.metadata.";
	const fields = fieldsOf(scout);
	assert.equal(fields[`${meta}trial`], "brief");
	assert.equal(fields[`${meta}leadModel`], "fake-model");
	assert.equal(fields[`${meta}exactRepeat`], "true");
	assert.equal(fields[`${meta}modelWaitMs`], "35");
	assert.equal(fields[`${meta}serverQueueMs`], "1.5");
	assert.equal(fieldsOf(turn)[`${meta}clientWaitMs`], "35");
	assert.equal(fieldsOf(turn)["langfuse.observation.usage_details"], undefined);
});

function piOutput() {
	const args = { command: "private-command", path: "private-argument" };
	const call = { toolName: "private-tool", toolCallId: "private-id" };
	const result = {
		content: [
			{ type: "text", text: "private-result" },
			{ type: "image", data: "private-image" },
		],
	};
	const message = {
		role: "assistant",
		model: "private-model",
		content: [
			{ type: "text", text: "private-answer" },
			{ type: "toolCall", args },
		],
		usage: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8, totalTokens: 26, "private-extra": 999 },
	};
	const update = { type: "message_update", message, assistantMessageEvent: { partial: message } };
	const events = [
		{ type: "message_end", message: { role: "user", content: "private-prompt", usage: message.usage } },
		{ type: "message_start", message },
		update,
		update,
		{ type: "message_end", message },
		{ type: "tool_execution_start", ...call, args },
		{ type: "tool_execution_update", ...call, partialResult: result },
		{ type: "tool_execution_end", ...call, result, isError: true },
		{ type: "message_end", message: { role: "toolResult", ...call, ...result, isError: true } },
		{ type: "tool_execution_end", toolCallId: "private-other", result, isError: false },
		{ type: "turn_end", message },
		{ type: "agent_end", messages: [message] },
		{
			type: "message_end",
			message: {
				role: "assistant",
				errorMessage: FAILURE,
				usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 0, totalTokens: 60 },
			},
		},
	];
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

function preview(
	role: string,
	attempt: number,
	host: string,
	outcome: string,
	counts = {},
	extra: {
		repository?: string;
		issue?: number;
		issueTitle?: string;
		prompt?: string;
		system?: string;
		summary?: string;
		finalOutput?: unknown;
	} = {},
) {
	const input = JSON.stringify({
		...(extra.repository ? { repository: extra.repository, issue: extra.issue } : {}),
		...(extra.issueTitle ? { issueTitle: extra.issueTitle } : {}),
		role,
		attempt,
		host,
		...(extra.prompt !== undefined ? { prompt: extra.prompt } : {}),
		...(extra.system !== undefined ? { system: extra.system } : {}),
	});
	const output = JSON.stringify({
		outcome,
		...counts,
		...(extra.summary ? { summary: extra.summary } : {}),
		...(extra.finalOutput !== undefined ? { finalOutput: extra.finalOutput } : {}),
	});
	const name = extra.repository
		? `${extra.repository}#${extra.issue} · ${role} ${attempt}: ${outcome}`
		: `${role} ${attempt}: ${outcome}`;
	return {
		"langfuse.trace.name": name,
		"langfuse.observation.type": "agent",
		"langfuse.observation.input": input,
		"langfuse.observation.output": output,
		"langfuse.trace.input": input,
		"langfuse.trace.output": output,
	};
}

const SUMMARY = {
	modelCalls: 2,
	input: 15,
	output: 26,
	cacheRead: 37,
	cacheWrite: 8,
	totalTokens: 86,
	toolCalls: 2,
	toolFailures: 1,
};
const TOTALS = {
	[`${PREFIX}piModelCalls`]: 2,
	[`${PREFIX}piInputTokens`]: 15,
	[`${PREFIX}piOutputTokens`]: 26,
	[`${PREFIX}piCacheReadTokens`]: 37,
	[`${PREFIX}piCacheWriteTokens`]: 8,
	[`${PREFIX}piTotalTokens`]: 86,
	[`${PREFIX}piToolCalls`]: 2,
	[`${PREFIX}piToolFailures`]: 1,
};

test(
	"the watch posts one root per continuation, death, retry and review, not a merge",
	TEST_THAT_STARTS_PROCESSES,
	async (t) => {
		const { posts, environment } = await listen(t);
		const issue = `${ISSUE}\n${PRIVATE_PATH}\nFake engine: continue-then-die-once\nFake reviewer: approve`;
		const review = reviewWorld(api, issue);
		const { world } = review;
		Object.assign(world.parts.environment, environment, { FAKE_ENGINE_API_KEY: "private-token" });
		const { record } = world.folderOf("alpha-7-builder-1");
		world.afterEachTick.push((tick) => {
			if (tick.number === 1) {
				appendFileSync(join(record, ENGINE_OUTPUT_FILE), `${OUTPUT}\n${piOutput()}${FAILURE}\n`);
			}
		});
		review.stopWhen(() => review.reviewsByTheReviewer().length > 0);
		assert.equal(await world.watch(), 0);
		assert.equal(lockIn(review.bare, 7), undefined);
		assert.deepEqual(diagnostics(world.lines), []);
		assert.doesNotMatch(readFileSync(join(record, "engine-call.json"), "utf8"), /LANGFUSE|private-/);
		assert.equal(posts.length, 4, world.lines.join("\n"));
		const traces = posts.map(({ body, headers, method, url }) => {
			assert.deepEqual([method, url, headers["content-type"]], ["POST", PATH, "application/json"]);
			assert.equal(headers.authorization, `Bearer ${SECRET}`);
			assert.equal(headers["langfuse-project-id"], PROJECT);
			assert.equal(headers["x-langfuse-ingestion-version"], "4");
			return spanOf(body);
		});
		assert.equal(new Set(traces.map((span) => span.traceId)).size, 4);
		assert.deepEqual(
			traces.map((span) => span.status.code),
			[1, 2, 1, 1],
		);
		const expectedRuns = ["alpha-7-builder-1", "alpha-7-builder-2", "alpha-7-builder-3", "alpha-7-reviewer-4"];
		traces.forEach((span, index) => {
			const fields = fieldsOf(span);
			const role = index === 3 ? "reviewer" : "builder";
			const outcome = ["continue", "died", "ready", "approve"][index] ?? "";
			assert.equal(fields["session.id"], "github:12345:7");
			assert.equal(fields[`${PREFIX}repository`], ALPHA);
			assert.equal(fields[`${PREFIX}project`], ALPHA.toLowerCase());
			assert.equal(fields[`${PREFIX}issue`], "7");
			assert.equal(fields[`${PREFIX}issueTitle`], "Add hello.txt");
			assert.equal(fields[`${PREFIX}run`], expectedRuns[index]);
			assert.equal(fields[`${PREFIX}schema`], "2");
			assert.equal(fields[`${PREFIX}effort`], FAKE_MODEL.thinking);
			assert.equal(fields[`${PREFIX}branch`], "run/7");
			assert.match(String(fields[`${PREFIX}fixedPromptDigest`]), /^[a-f0-9]{64}$/);
			assert.match(String(fields[`${PREFIX}base`]), /^[a-f0-9]{40}$/);
			assert.equal(fields[`${PREFIX}trigger`], ["initial", "continue", "restart", "review"][index]);
			if (index >= 2) {
				assert.match(String(fields[`${PREFIX}pullRequest`]), /^\d+$/);
				assert.match(String(fields[`${PREFIX}candidate`]), /^[a-f0-9]{40}$/);
			}
			if (index === 3) {
				assert.equal(fields[`${PREFIX}reviewedHead`], fields[`${PREFIX}candidate`]);
			}
			assert.equal(fields[`${PREFIX}attempt`], String(index + 1));
			assert.equal(fields[`${PREFIX}host`], "studio");
			assert.equal(fields[`${PREFIX}role`], role);
			assert.equal(fields[`${PREFIX}provider`], FAKE_MODEL.provider);
			assert.equal(fields[`${PREFIX}model`], FAKE_MODEL.model);
			assert.equal(fields[`${PREFIX}outcome`], outcome);
			assert.equal(fields["langfuse.trace.name"], `${ALPHA}#7 · ${role} ${index + 1}: ${outcome}`);
			const input = JSON.parse(String(fields["langfuse.trace.input"]));
			assert.equal(input.repository, ALPHA);
			assert.equal(input.issue, 7);
			assert.equal(input.issueTitle, "Add hello.txt");
			const output = JSON.parse(String(fields["langfuse.trace.output"]));
			assert.equal(output.outcome, outcome);
			if (index === 0) {
				assert.equal(input.prompt, "private-prompt");
				assert.deepEqual(output.finalOutput, { errorMessage: FAILURE });
				assert.equal(fields[`${PREFIX}piTotalTokens`], 86);
				assert.equal(fields[`${PREFIX}piToolFailures`], 1);
			}
			if (outcome !== "died") {
				assert.equal(typeof output.summary, "string");
				assert.ok(output.summary.length > 0);
			}
		});
	},
);

function oneIssue(body: string) {
	const world = watchWorld([ALPHA], { realPauseMs: 20 });
	const configure = (project?: string) =>
		world.writeConfig({
			repositories: [ALPHA],
			places: ["mac"],
			engine: FAKE_MODEL,
			limits: TIMES_LONGER_THAN_A_TEST,
			traceProjects: project ? { [ALPHA.toUpperCase()]: project } : undefined,
		});
	configure();
	const github = world.githubOf(ALPHA);
	github.addIssue({ number: 7, labels: ["run:mac"], created_at: minutesAgo(10), title: ISSUE, body });
	return { world, github, configure, bare: world.repositories[0]?.bare ?? "" };
}

async function recoveryReceiver(t: TestContext) {
	const { environment, posts } = await listen(t);
	let consumed = false;
	function observe(worker: Worker) {
		worker.on("message", (message: unknown) => {
			consumed ||= isRecord(message) && message.result === "delivered";
		});
	}
	process.on("worker", observe);
	t.after(() => process.off("worker", observe));
	const waitForDelivery = () => until(() => consumed, "the client consumed the Langfuse response", 8000);
	return { environment, posts, waitForDelivery };
}

for (const outcome of ["ready", "stopped"]) {
	test(`local recovery counts a ${outcome} attempt once`, TEST_THAT_STARTS_PROCESSES, async (t) => {
		const { environment, posts, waitForDelivery } = await recoveryReceiver(t);
		const stopped = outcome === "stopped";
		const { world, github, bare, configure } = oneIssue(stopped ? "Fake engine: sleep" : ISSUE);
		configure("original-product");
		const run = "alpha-7-builder-1";
		const { record } = world.folderOf(run);
		Object.assign(world.parts.environment, environment);
		if (stopped) {
			world.afterEachTick.push((tick) => {
				if (tick.number === 1) {
					closeIssue(github, 7, "completed", undefined);
				}
			});
			stopTheMachineAfter(world, github, () => isOver(record));
		} else {
			stopTheMachineAfter(world, github, () => github.comments.some((comment) => comment.issue === 7));
		}
		assert.equal(await world.watch(), 0);
		assert.ok(lockIn(bare, 7));
		assert.equal(posts.length, 0);
		appendFileSync(join(record, ENGINE_OUTPUT_FILE), piOutput());
		const local = world.localRun(run);
		assert.equal(local.startFacts.project, "original-product");
		for (const file of [TASK_FILE, SANDBOX_SETTINGS_FILE]) {
			assert.doesNotMatch(readFileSync(join(record, file), "utf8"), /original-product/);
		}
		configure("new-product");
		if (stopped) {
			delete local.startFacts.project;
			writeFileSync(join(record, LOCAL_RUN_FILE), JSON.stringify(local));
			assert.deepEqual(localRunsHere(world.runsRoot), []);
			const now = world.parts.now;
			Object.assign(world.parts, { now: () => now() + LONGER_THAN_THE_LEASE_MS });
		} else {
			const repository = "rook/alpha";
			moveToLegacyFolder(world.runsRoot, ALPHA, run);
			putRun(world.runsRoot, { repository, issue: 7, started: 1, over: Date.now() }, "scoped");
			assert.equal(readRunsFolder(world.runsRoot).runs[0]?.facts.repository, repository);
		}
		const next = theSameMachineAgain(world, github, waitForDelivery);
		assert.equal(await next.watch(), 0);
		assert.equal(lockIn(bare, 7), undefined);
		assert.equal(posts.length, 1);
		assert.equal(posts[0]?.headers["langfuse-project-id"], PROJECT);
		const fields = fieldsOf(spanOf(posts[0]?.body));
		assert.equal(fields[`${PREFIX}project`], stopped ? ALPHA.toLowerCase() : "original-product");
		assert.equal(fields[`${PREFIX}trigger`], "initial");
		assert.equal(fields[`${PREFIX}outcome`], outcome);
		assert.equal(fields[`${PREFIX}piTotalTokens`], 86);
		assert.equal(fields[`${PREFIX}piToolFailures`], 1);
		assert.equal(fields[`${PREFIX}model`], FAKE_MODEL.model);
		assert.deepEqual(diagnostics([...world.lines, ...next.lines]), []);
	});
}

test(
	"a host that releases a recovered lock reports the failed publication, not the ready handoff",
	TEST_THAT_STARTS_PROCESSES,
	async (t) => {
		const { environment, posts, waitForDelivery } = await recoveryReceiver(t);
		const { world, github, bare, configure } = oneIssue(ISSUE);
		Object.assign(world.parts.environment, environment);
		stopTheMachineAfter(world, github, () => github.comments.some((comment) => comment.body.includes(FAILURE)));
		const failureAtTheStop = github.failWhen;
		github.failWhen = (argv) => (argv[0] === "pr" && argv[1] === "create" ? FAILURE : failureAtTheStop(argv));
		assert.equal(await world.watch(), 0);
		assert.ok(lockIn(bare, 7));
		assert.equal(posts.length, 0);
		configure("publisher-product");
		const legacy = github.comments.find((comment) => comment.body.includes(FAILURE));
		assert.ok(legacy);
		legacy.body = legacy.body.replace(`,"build":"${world.parts.build}"`, "");
		const next = anotherMachine(world, github, waitForDelivery);
		assert.equal(await next.watch(), 0);
		assert.equal(lockIn(bare, 7), undefined);
		const [mark] = runMarksOf(github, 7);
		assert.equal(mark?.outcome, "ready");
		assert.equal(mark?.publicationFailed, true);
		assert.equal(mark?.build, undefined);
		assert.equal(posts.length, 1);
		const span = spanOf(posts[0]?.body);
		assert.equal(span.status.code, 2);
		assert.equal(span.endTimeUnixNano, `${mark?.endedAt}000000`);
		assert.equal(fieldsOf(span)[`${PREFIX}outcome`], "publication-failed");
		assert.equal(fieldsOf(span)[`${PREFIX}host`], "studio");
		assert.equal(fieldsOf(span)[`${PREFIX}publisher`], "laptop");
		assert.equal(fieldsOf(span)[`${PREFIX}build`], undefined);
		assert.equal(fieldsOf(span)[`${PREFIX}model`], undefined);
		assert.equal(fieldsOf(span)[`${PREFIX}project`], ALPHA.toLowerCase());
		assert.deepEqual(diagnostics([...world.lines, ...next.lines]), []);
	},
);

test(
	"rejection and a stalled response do not hold locks, the next publication, the next poll or shutdown",
	TEST_THAT_STARTS_PROCESSES,
	async (t) => {
		const { posts, environment } = await listen(t, (response) => {
			if (posts.length === 1) {
				response.writeHead(401).end(`${FAILURE} ${SECRET}`);
			}
		});
		const { world, github, bare } = oneIssue("Fake engine: sleep");
		Object.assign(world.parts.environment, environment);
		world.afterEachTick.push((tick) => {
			if (tick.number === 1) {
				closeIssue(github, 7, "completed", undefined);
			}
			if (posts.length > 0 && !github.issues.has(8)) {
				github.addIssue({ number: 8, labels: ["run:mac"], created_at: minutesAgo(5) });
			}
			if (posts.length === 2 || tick.number > 100) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.equal(lockIn(bare, 7), undefined);
		assert.equal(lockIn(bare, 8), undefined);
		assert.equal(github.pullRequests.length, 1);
		assert.equal(posts.length, 2);
		assert.equal(fieldsOf(spanOf(posts[1]?.body))[`${PREFIX}outcome`], "ready");
		const span = spanOf(posts[0]?.body);
		assert.equal(fieldsOf(span)[`${PREFIX}outcome`], "stopped");
		assert.equal(span.status.code, 2);
		assert.deepEqual(diagnostics(world.lines), [
			"Langfuse export dropped: rejected.",
			"Langfuse export dropped: shutdown (delivery unknown).",
		]);
	},
);

test(
	"a refused connection then a lost worker leave both publications and lock releases intact",
	TEST_THAT_STARTS_PROCESSES,
	async (t) => {
		const { environment, server } = await listen(t);
		server.close();
		await once(server, "close");
		const { world, github, bare } = oneIssue(ISSUE);
		Object.assign(world.parts.environment, environment);
		let starts = 0;
		let exited = false;
		function observe(worker: Worker) {
			starts++;
			worker.once("message", () => worker.terminate().catch(assert.fail));
			worker.once("exit", () => {
				exited = true;
			});
		}
		process.on("worker", observe);
		t.after(() => process.off("worker", observe));
		world.afterEachTick.push((tick) => {
			if (exited && !github.issues.has(8)) {
				github.addIssue({ number: 8, labels: ["run:mac"], created_at: minutesAgo(5) });
			}
			if (github.pullRequests.length === 2 || tick.number > 100) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.equal(starts, 1);
		assert.equal(github.pullRequests.length, 2);
		for (const issue of [7, 8]) {
			assert.equal(lockIn(bare, issue), undefined);
			assert.equal(runMarksOf(github, issue)[0]?.outcome, "ready");
		}
		assert.deepEqual(diagnostics(world.lines), [
			"Langfuse export dropped: unavailable (delivery unknown).",
			"Langfuse export dropped: closed (not submitted).",
		]);
	},
);

const RESPONSE = {
	role: "assistant",
	provider: "fake",
	model: "fake-model",
	content: OUTPUT,
	usage: { input: 5, output: 4, cacheRead: 90, cacheWrite: 1, totalTokens: 100 },
	timestamp: 1710000000500,
	durationMs: 120,
};

test("a generation carries only its own validated Pi estimate, without changing usage or pricing the parent", async () => {
	const record = tempFolderOfATest("private-record-");
	const cost = { input: 0.1, output: 0.2, cacheRead: 0.04, cacheWrite: 0, total: 0.34, note: SECRET };
	const estimates = [
		cost,
		undefined,
		{ ...cost, total: 0.35 },
		{ ...cost, cacheWrite: undefined },
		{ ...cost, input: -0.1, total: 0.14 },
		{ ...cost, input: "0.1" },
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		{ ...cost, output: null },
		{ ...cost, total: Number.MAX_VALUE, input: Number.MAX_VALUE },
		cost,
	];
	const events = estimates.map((estimate, index) => {
		const tokens = index === estimates.length - 1 ? { ...RESPONSE.usage, input: 0, totalTokens: 95 } : RESPONSE.usage;
		const message = { ...RESPONSE, usage: { ...tokens, cost: estimate } };
		return JSON.stringify({ type: "message_end", message });
	});
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), events.join("\n"));
	const usage = await piUsageIn(record, new AbortController().signal);
	assert.doesNotMatch(JSON.stringify(usage), NO_SECRETS);
	const wire = traceOf(1, ATTEMPT, usage, [SECRET]);
	assert.ok(wire);
	assert.doesNotMatch(wire, NO_SECRETS);
	const [root, first, ...others] = JSON.parse(wire).resourceSpans[0].scopeSpans[0].spans;
	const key = "langfuse.observation.cost_details";
	const source = "langfuse.observation.metadata.costSource";
	assert.equal(fieldsOf(root)[key], undefined);
	assert.equal(fieldsOf(first)[source], "pi-estimate");
	assert.equal(fieldsOf(first)["langfuse.observation.output"], JSON.stringify(OUTPUT));
	assert.equal(
		fieldsOf(first)[key],
		JSON.stringify({
			input: 0.1,
			output: 0.2,
			input_cached_tokens: 0.04,
			input_cache_creation: 0,
			total: 0.34,
		}),
	);
	assert.equal(others.length, estimates.length - 1);
	for (const child of others) {
		assert.equal(fieldsOf(child)[key], undefined);
		assert.equal(fieldsOf(child)[source], undefined);
		assert.ok(fieldsOf(child)["langfuse.observation.usage_details"]);
	}
});

test("a generation distinguishes unknown, successful and failed endings and keeps stop reason and error text", async () => {
	const record = tempFolderOfATest("private-record-");
	const endings = [
		{ message: {}, code: 0 },
		{ message: { stopReason: "private-reason" }, code: 0 },
		{ message: { stopReason: "stop" }, code: 1 },
		{ message: { stopReason: "length" }, code: 1 },
		{ message: { stopReason: "toolUse" }, code: 1 },
		{ message: { stopReason: "error" }, code: 2 },
		{ message: { stopReason: "aborted" }, code: 2 },
		{ message: { errorMessage: FAILURE }, code: 2 },
		{ message: {}, errorMessage: FAILURE, code: 2 },
		{ message: { stopReason: "stop", errorMessage: FAILURE }, code: 2 },
		{ message: { stopReason: "stop" }, errorMessage: FAILURE, code: 2 },
		{ message: { stopReason: "stop", errorMessage: "  " }, code: 1 },
	];
	const events = endings.map(({ message, errorMessage }) =>
		JSON.stringify({ type: "message_end", message: { ...RESPONSE, ...message }, errorMessage }),
	);
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), events.join("\n"));
	const usage = await piUsageIn(record, new AbortController().signal);
	assert.doesNotMatch(JSON.stringify(usage), NO_SECRETS);
	const body = traceOf(1, ATTEMPT, usage, [SECRET]);
	assert.ok(body);
	assert.doesNotMatch(body, NO_SECRETS);
	const [root, ...children] = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
	assert.equal(fieldsOf(root)[`${PREFIX}piModelCalls`], endings.length);
	assert.deepEqual(
		children.map((child: { status: { code: number } }) => child.status.code),
		endings.map(({ code }) => code),
	);
	assert.equal(fieldsOf(children[2])["langfuse.observation.metadata.stopReason"], "stop");
	assert.equal(fieldsOf(children[7])["langfuse.observation.metadata.errorMessage"], FAILURE);
	assert.equal(children[7].status.message, FAILURE);
});

test("real response times and complete counts make stable generations under one attempt", async (t) => {
	const { exporter, posts } = await receiver(t);
	const record = tempFolderOfATest("private-record-");
	const { usage } = RESPONSE;
	async function send(...changes: object[]) {
		const events = changes.map((change) =>
			JSON.stringify({ type: "message_end", message: { ...RESPONSE, ...change } }),
		);
		writeFileSync(join(record, ENGINE_OUTPUT_FILE), events.join("\n"));
		const received = posts.length + 1;
		await delivered(exporter.send, record);
		assert.equal(posts.length, received);
		const body = posts.at(-1)?.body;
		assert.ok(body);
		assert.doesNotMatch(body, NO_SECRETS);
		return JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
	}
	const failed = { timestamp: 1710000001200, stopReason: "error", errorMessage: FAILURE };
	const [root, first, second] = await send({}, failed);
	assert.deepEqual(await send({}, failed), [root, first, second]);
	assert.equal(root.spanId, spanOf(traceOf(1, ATTEMPT)).spanId);
	assert.equal(fieldsOf(root)["langfuse.observation.type"], "agent");
	assert.equal(fieldsOf(root)["langfuse.observation.usage_details"], undefined);
	assert.equal(
		fieldsOf(root)["langfuse.trace.output"],
		JSON.stringify({
			outcome: "ready",
			modelCalls: 2,
			input: 10,
			output: 8,
			cacheRead: 180,
			cacheWrite: 2,
			totalTokens: 200,
			finalOutput: OUTPUT,
		}),
	);
	assert.notEqual(first.spanId, second.spanId);
	for (const child of [first, second]) {
		assert.equal(child.traceId, root.traceId);
		assert.equal(child.parentSpanId, root.spanId);
		assert.equal(fieldsOf(child)["langfuse.observation.type"], "generation");
		assert.equal(fieldsOf(child)["langfuse.observation.model.name"], "fake-model");
		assert.equal(fieldsOf(child)["langfuse.observation.output"], JSON.stringify(OUTPUT));
		assert.equal(
			fieldsOf(child)["langfuse.observation.usage_details"],
			JSON.stringify({
				input: 5,
				output: 4,
				input_cached_tokens: 90,
				input_cache_creation: 1,
				total: 100,
			}),
		);
	}
	assert.equal(first.startTimeUnixNano, "1710000000500000000");
	assert.equal(first.endTimeUnixNano, "1710000000620000000");
	assert.equal(first.status.code, 0);
	assert.equal(second.status.code, 2);
	assert.equal(second.status.message, FAILURE);
	for (const invalid of [
		{ model: PRIVATE_PATH },
		{ provider: SECRET },
		{ timestamp: 0 },
		{ durationMs: -1 },
		{ durationMs: 31000 },
		{ usage: { ...usage, totalTokens: 1 } },
		{ usage: { ...usage, input: undefined } },
	]) {
		assert.equal((await send({}, invalid)).length, 1);
	}
	assert.equal((await send(...Array(129).fill({}))).length, 1);
});

test("missing, broken or over-budget output cannot suppress a dead attempt or enter diagnostics", async (t) => {
	const { exporter, posts, lines } = await receiver(t);
	const record = tempFolderOfATest("private-record-");
	const file = join(record, ENGINE_OUTPUT_FILE);
	const died = { ...ATTEMPT, outcome: "died" };
	const summary = traceOf(1, died);
	const send = async () => {
		const received = posts.length + 1;
		await delivered(exporter.send, record, died);
		assert.equal(posts.length, received);
		return posts.at(-1)?.body;
	};
	assert.equal(await send(), summary);
	const broken = `{"type":"message_end","private-broken":`;
	writeFileSync(file, `${broken}\n${FAILURE}\n${broken}`);
	assert.equal(await send(), summary);
	writeFileSync(file, `${broken}\n${piOutput()}${broken}`);
	const observed = spanOf(await send());
	assert.equal(observed.traceId, spanOf(summary).traceId);
	assert.deepEqual(fieldsOf(observed), {
		...fieldsOf(spanOf(summary)),
		...preview("builder", 2, "worker", "died", SUMMARY, {
			prompt: "private-prompt",
			finalOutput: { errorMessage: FAILURE },
		}),
		...TOTALS,
	});
	truncateSync(file, 1024 ** 3);
	assert.equal(await send(), summary);
	writeFileSync(file, piOutput() + "\n".repeat(100_000));
	assert.equal(await send(), summary);
	assert.deepEqual(lines, []);
});

test("a scan still reading after two seconds sends only the original attempt span", async (t) => {
	const { exporter, posts, lines } = await receiver(t, undefined, "mock");
	const record = tempFolderOfATest("private-record-");
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), piOutput());
	t.mock.timers.enable({ apis: ["setTimeout"] });
	exporter.send(1, ATTEMPT, record);
	await new Promise<void>((ready) => setImmediate(ready));
	t.mock.timers.tick(2000);
	t.mock.timers.reset();
	await until(() => posts.length === 1, "the span without the slow scan");
	assert.equal(posts[0]?.body, traceOf(1, ATTEMPT));
	assert.deepEqual(lines, []);
});

test("only complete safe totals survive across reads, including an explicit zero", async (t) => {
	const { exporter, posts, lines } = await receiver(t);
	const record = tempFolderOfATest("private-record-");
	const file = join(record, ENGINE_OUTPUT_FILE);
	const answer = (usage: unknown, text = "private-answer") =>
		JSON.stringify({ type: "message_end", message: { role: "assistant", usage, text } });
	const events = [
		answer({ input: 1, output: 1, cacheRead: 1, cacheWrite: 0, totalTokens: 3 }, "x".repeat(300_000)),
		answer({ input: 99 }, "x".repeat(1024 ** 2)),
		answer({ input: "private-count", output: -1, cacheRead: 0.5, cacheWrite: 0, totalTokens: Number.MAX_SAFE_INTEGER }),
		answer({ input: 4, output: 5, cacheRead: 6, cacheWrite: 0, totalTokens: 15 }),
		JSON.stringify({ type: "tool_execution_end", isError: false }),
	];
	writeFileSync(file, events.join("\r\n"));
	await delivered(exporter.send, record);
	const metadata = fieldsOf(spanOf(traceOf(1, ATTEMPT)));
	assert.deepEqual(fieldsOf(spanOf(posts[0]?.body)), {
		...metadata,
		...preview("builder", 2, "worker", "ready", { modelCalls: 3, cacheWrite: 0, toolCalls: 1, toolFailures: 0 }),
		[`${PREFIX}piModelCalls`]: 3,
		[`${PREFIX}piCacheWriteTokens`]: 0,
		[`${PREFIX}piToolCalls`]: 1,
		[`${PREFIX}piToolFailures`]: 0,
	});
	appendFileSync(file, `\n${answer(undefined)}\n{"type":"tool_execution_end","isError":"private-flag"}`);
	await delivered(exporter.send, record);
	assert.deepEqual(fieldsOf(spanOf(posts[1]?.body)), {
		...metadata,
		...preview("builder", 2, "worker", "ready", { modelCalls: 4, toolCalls: 2 }),
		[`${PREFIX}piModelCalls`]: 4,
		[`${PREFIX}piToolCalls`]: 2,
	});
	assert.deepEqual(lines, []);
});

test("an unavailable receiver, a redirect and a partial rejection drop only the export without reporting content", async (t) => {
	let first = true;
	const fake = await receiver(t, (response) => {
		if (first) {
			first = false;
			response.writeHead(307, { Location: `/${SECRET}` }).end(FAILURE);
			return;
		}
		response.end(JSON.stringify({ partialSuccess: { rejectedSpans: "1", errorMessage: FAILURE } }));
	});
	const { exporter, server, lines, posts } = fake;
	exporter.send(1, ATTEMPT);
	await until(() => lines.length === 1, "the redirect is refused");
	exporter.send(1, ATTEMPT);
	await until(() => lines.length === 2, "the response refused the span");
	server.close();
	await once(server, "close");
	exporter.send(1, ATTEMPT);
	await until(() => lines.length === 3, "the port is closed");
	assert.equal(posts.length, 2);
	assert.equal(posts[0]?.body, posts[1]?.body);
	assert.deepEqual(
		lines,
		["rejected", "rejected", "unavailable (delivery unknown)"].map((reason) => `Langfuse export dropped: ${reason}.`),
	);
});

test("a failed diagnostic cannot fail the watch or hold an export", async (t) => {
	const { environment } = await listen(t);
	const exporter = langfuseOf(environment, () => {
		throw new Error(FAILURE);
	});
	assert.ok(exporter);
	exporter.send(1, ATTEMPT);
	assert.doesNotThrow(exporter.stop);
});

test("an idle watch sends without another tick to wake it", { timeout: 8000 }, async (t) => {
	const { exporter, server, lines } = await receiver(t);
	const received = once(server, "request");
	await new Promise<void>((ready) => setImmediate(ready));
	exporter.send(1, ATTEMPT);
	await received;
	assert.deepEqual(lines, []);
});

for (const elapsed of [4999, 5000, 6300]) {
	test(`after a ${elapsed} ms scan wake, check the clock before HTTP even with the export timer pending`, async (t) => {
		const { exporter, posts, lines } = await receiver(t, undefined, "mock");
		const requests = channel("http.client.request.start");
		const started = t.mock.fn();
		requests.subscribe(started);
		t.after(() => requests.unsubscribe(started));
		const record = tempFolderOfATest("private-record-");
		writeFileSync(join(record, ENGINE_OUTPUT_FILE), piOutput());
		let clock = 100;
		t.mock.method(performance, "now", () => clock);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		exporter.send(1, ATTEMPT, record);
		await new Promise<void>((ready) => setImmediate(ready));
		clock += elapsed;
		t.mock.timers.tick(2000);
		t.mock.timers.reset();
		await until(() => posts.length > 0 || lines.length > 0, "either a post or a deadline diagnostic");
		assert.equal(started.mock.callCount(), elapsed < 5000 ? 1 : 0);
		if (elapsed < 5000) {
			assert.equal(posts.length, 1);
			assert.deepEqual(lines, []);
			return;
		}
		assert.equal(posts.length, 0);
		const suffix = elapsed >= 6000 ? "; late callback" : "";
		assert.deepEqual(lines, [`Langfuse export dropped: timeout (not submitted${suffix}).`]);
		for (let id = 2; id <= 5; id++) {
			exporter.send(id, ATTEMPT);
		}
		await until(() => posts.length === 4, "all four places free after rejecting the overdue payload");
		assert.equal(lines.length, 1);
	});
}

test("a handoff cannot restart the five seconds or supply a future or invalid offer time", async (t) => {
	const { exporter, posts } = await receiver(t);
	t.mock.method(performance, "now", () => 6000);
	const results: (string | undefined)[] = [];
	for (const offeredAt of [1000, 6001, Number.NaN]) {
		exporter.send(1, ATTEMPT, undefined, { offeredAt, settled: (reason) => results.push(reason) });
	}
	await new Promise<void>((ready) => setImmediate(ready));
	assert.deepEqual(results, ["timeout (not submitted)", "invalid metadata", "invalid metadata"]);
	assert.deepEqual(posts, []);
});

test("a delayed deadline during the scan reports no submission and frees the export", async (t) => {
	const { exporter, posts, lines } = await receiver(t, undefined, "mock");
	const record = tempFolderOfATest("private-record-");
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), piOutput());
	let now = 0;
	t.mock.method(performance, "now", () => now);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	exporter.send(1, ATTEMPT, record);
	await new Promise<void>((ready) => setImmediate(ready));
	now = 9000;
	t.mock.timers.tick(5000);
	t.mock.timers.reset();
	assert.deepEqual(lines, ["Langfuse export dropped: timeout (not submitted; late callback)."]);
	exporter.send(2, ATTEMPT);
	await until(() => posts.length === 1, "room after cancellation");
	assert.equal(fieldsOf(spanOf(posts[0]?.body))["session.id"], "github:2:7");
});

test("an unfinished reply reports unknown delivery, not a rejected or unsent request", async (t) => {
	const { exporter, posts, port, lines } = await receiver(
		t,
		(response) => {
			response.writeHead(200).write(FAILURE);
		},
		"mock",
	);
	const responses = channel("http.client.response.finish");
	const partial = Promise.withResolvers<void>();
	t.mock.method(performance, "now", () => 0);
	function observe(message: unknown) {
		const response = isRecord(message) && message.response;
		if (response instanceof IncomingMessage && response.socket.remotePort === port) {
			response.once("data", () => partial.resolve());
		}
	}
	responses.subscribe(observe);
	t.after(() => responses.unsubscribe(observe));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	exporter.send(1, ATTEMPT);
	await partial.promise;
	t.mock.timers.tick(5000);
	t.mock.timers.reset();
	exporter.stop();
	assert.equal(posts.length, 1);
	assert.deepEqual(lines, ["Langfuse export dropped: timeout (response body; delivery unknown)."]);
});

test("four pending exports fill the watch; the deadline frees each place", async (t) => {
	const four = Promise.withResolvers<void>();
	t.mock.method(performance, "now", () => 0);
	const { exporter, posts, lines } = await receiver(
		t,
		() => {
			if (posts.length === 4) {
				four.resolve();
			}
		},
		"mock",
	);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (let index = 1; index <= 5; index += 1) {
		exporter.send(index, ATTEMPT);
	}
	assert.deepEqual(lines, ["Langfuse export dropped: full."]);
	await four.promise;
	t.mock.timers.tick(5000);
	t.mock.timers.reset();
	assert.deepEqual(
		lines.slice(1),
		Array(4).fill("Langfuse export dropped: timeout (awaiting headers; delivery unknown)."),
	);
	assert.equal(posts.length, 4);
	exporter.send(6, ATTEMPT);
	await until(() => posts.length === 5, "room after the deadline");
});

function fullTraceEvents() {
	const longText = "a".repeat(20_000);
	const tool = (
		id: string,
		name: string,
		args: object,
		text: string,
		end: number,
		durationMs: number,
		isError: boolean,
	) => [
		{ type: "tool_execution_start", toolCallId: id, toolName: name, args },
		{
			type: "tool_execution_end",
			toolCallId: id,
			toolName: name,
			durationMs,
			isError,
			result: {
				content: [
					{ type: "text", text },
					...(isError ? [] : [{ type: "image", mimeType: "image/png", data: "RAW_BASE64_BYTES" }]),
				],
			},
		},
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				isError,
				timestamp: end,
				durationMs,
				content: [{ type: "text", text }],
			},
		},
	];
	return [
		{
			type: "message_end",
			message: { role: "system", content: "", sections: { preamble: "System rules", project_context: "Repo context" } },
		},
		{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Fix the bug in app.ts" }] } },
		{
			type: "message_end",
			message: {
				...RESPONSE,
				timestamp: 1710000001000,
				durationMs: 500,
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinking: "Inspect app.ts first", thinkingSignature: "sig-hidden" },
					{ type: "text", text: "Reading app.ts", textSignature: "txt-sig-hidden" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "app.ts" } },
				],
			},
		},
		...tool("call-1", "read", { path: "app.ts" }, longText, 1710000001600, 40, false),
		...tool("call-2", "bash", { command: "npm test" }, "exit code 1", 1710000001800, 120, true),
		{
			type: "message_end",
			message: {
				...RESPONSE,
				timestamp: 1710000002000,
				durationMs: 300,
				stopReason: "stop",
				content: [{ type: "text", text: "Patched app.ts and verified." }],
			},
		},
	];
}

test("traces export prompts, thinking, tool calls, tool spans, and bounded content", async () => {
	const record = tempFolderOfATest("full-trace-");
	writeFileSync(
		join(record, ENGINE_OUTPUT_FILE),
		fullTraceEvents()
			.map((event) => JSON.stringify(event))
			.join("\n"),
	);
	const usage = await piUsageIn(record, new AbortController().signal);
	const attempt: Attempt = {
		...ATTEMPT,
		repository: "octo/alpha",
		issueTitle: "Fix app.ts crash",
		run: "alpha-7-builder-2",
		build: "deadbeef",
		summary: "Fixed null check in app.ts.",
	};
	const wire = traceOf(1, attempt, usage);
	assert.ok(wire);
	assert.doesNotMatch(wire, /sig-hidden|txt-sig-hidden|RAW_BASE64_BYTES/);
	const spans = JSON.parse(wire).resourceSpans[0].scopeSpans[0].spans;
	assert.equal(spans.length, 5);
	const [root, gen1, gen2, tool1, tool2] = spans;
	const rootFields = fieldsOf(root);
	assert.equal(rootFields["langfuse.trace.name"], "octo/alpha#7 · builder 2: ready");
	assert.equal(rootFields[`${PREFIX}repository`], "octo/alpha");
	assert.equal(rootFields[`${PREFIX}issueTitle`], "Fix app.ts crash");
	assert.equal(rootFields[`${PREFIX}run`], "alpha-7-builder-2");
	assert.equal(rootFields[`${PREFIX}build`], "deadbeef");
	const rootInput = JSON.parse(String(rootFields["langfuse.trace.input"]));
	assert.equal(rootInput.system, "System rules\n\nRepo context");
	assert.equal(rootInput.prompt, "Fix the bug in app.ts");
	const rootOutput = JSON.parse(String(rootFields["langfuse.trace.output"]));
	assert.equal(rootOutput.summary, "Fixed null check in app.ts.");
	assert.deepEqual(rootOutput.finalOutput, [{ type: "text", text: "Patched app.ts and verified." }]);
	const gen1Input = JSON.parse(String(fieldsOf(gen1)["langfuse.observation.input"]));
	assert.deepEqual(
		gen1Input.map((item: { role: string }) => item.role),
		["system", "user"],
	);
	const gen1Output = JSON.parse(String(fieldsOf(gen1)["langfuse.observation.output"]));
	assert.deepEqual(gen1Output, [
		{ type: "thinking", thinking: "Inspect app.ts first" },
		{ type: "text", text: "Reading app.ts" },
		{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "app.ts" } },
	]);
	const gen2Input = JSON.parse(String(fieldsOf(gen2)["langfuse.observation.input"]));
	assert.deepEqual(
		gen2Input.map((item: { role: string; name?: string }) => [item.role, item.name]),
		[
			["tool", "read"],
			["tool", "bash"],
		],
	);
	assert.equal(tool1.parentSpanId, root.spanId);
	assert.equal(tool1.name, "read");
	assert.equal(tool1.startTimeUnixNano, "1710000001560000000");
	assert.equal(tool1.endTimeUnixNano, "1710000001600000000");
	assert.equal(tool1.status.code, 1);
	assert.equal(fieldsOf(tool1)["langfuse.observation.type"], "tool");
	assert.equal(fieldsOf(tool1)["langfuse.observation.metadata.toolCallId"], "call-1");
	assert.equal(fieldsOf(tool1)["langfuse.observation.metadata.isError"], "false");
	assert.deepEqual(JSON.parse(String(fieldsOf(tool1)["langfuse.observation.input"])), { path: "app.ts" });
	const tool1Output = JSON.parse(String(fieldsOf(tool1)["langfuse.observation.output"]));
	assert.match(tool1Output[0].text, /\.\.\.\[truncated\]$/);
	assert.deepEqual(tool1Output[1], { type: "image", mimeType: "image/png" });
	assert.equal(tool2.name, "bash");
	assert.equal(tool2.status.code, 2);
	assert.equal(fieldsOf(tool2)["langfuse.observation.metadata.isError"], "true");
	assert.deepEqual(JSON.parse(String(fieldsOf(tool2)["langfuse.observation.output"])), [
		{ type: "text", text: "exit code 1" },
	]);
	assert.equal(traceOf(1, attempt, usage), wire);
});

test("attempt dimensions survive bounded capture; unknown generations never mean free calls", async () => {
	const record = tempFolderOfATest("dimension-trace-");
	const lines = [{ type: "message_end", message: { role: "user", content: "x".repeat(20000) } }, ...fullTraceEvents()];
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), lines.map((event) => JSON.stringify(event)).join("\n"));
	const usage = await piUsageIn(record, new AbortController().signal);
	const release = "a1".repeat(20);
	const start = {
		release,
		issueDigest: "a1".repeat(32),
		fixedPromptDigest: "b2".repeat(32),
		initialHead: release,
		trigger: "comment",
		workspaceReadyAt: 1710000000001,
		nodeVersion: "v24.1.0",
	};
	assert.deepEqual(savedFacts({ ...start, extra: "no" }), { startFacts: start });
	assert.deepEqual(savedFacts({ ...start, trigger: "unknown-input" }), {});
	for (const project of [42, {}, "bad slug", "x".repeat(49), "sk-1234567890abcdefghij", "rook/alpha", "OCTO/alpha"]) {
		assert.deepEqual(savedFacts({ ...start, project }, ALPHA), { startFacts: start });
	}
	const measurement = {
		start,
		base: release,
		branch: "run/7",
		sandbox: "sandbox-exec",
		publisher: "worker",
		candidate: release,
		pullRequest: 12,
		reviewedHead: undefined,
		workerOutcome: "ready",
		ownerHold: false,
	};
	const run = { ...ATTEMPT, repository: "octo/alpha", build: release.slice(0, 7), measurement };
	const fields = fieldsOf(spanOf(traceOf(1, run, { ...usage, tools: [], responses: [] })));
	assert.equal(fields[`${PREFIX}contentClipped`], "true");
	assert.equal(fields[`${PREFIX}generationCoverage`], "partial");
	assert.equal(fields[`${PREFIX}priceCoverage`], "partial");
	assert.equal(fields[`${PREFIX}toolCoverage`], "partial");
	assert.equal(fields[`${PREFIX}pullRequestUrl`], "https://github.com/octo/alpha/pull/12");
	assert.equal(fields["langfuse.release"], release);
	assert.equal(fields[`${PREFIX}effort`], "off");
	assert.doesNotMatch(traceOf(1, run, {}, [release]) ?? "", new RegExp(release));
	const unavailable = fieldsOf(spanOf(traceOf(1, { ...run, build: "1234567" })));
	assert.equal(unavailable[`${PREFIX}priceCoverage`], "unknown");
	assert.equal(unavailable["langfuse.release"], undefined);
});

test("secrets and PEM keys are scrubbed from exported trace content while keeping valid JSON", async (t) => {
	const { posts, environment, print } = await listen(t);
	const apiToken = "machine-api-secret-value";
	const ghToken = "ghp_1234567890abcdefghij1234567890";
	const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----";
	const exporter = langfuseOf({ ...environment, OPENAI_API_KEY: apiToken }, print);
	assert.ok(exporter);
	t.after(exporter.stop);
	const record = tempFolderOfATest("scrub-trace-");
	const events = [
		{
			type: "message_end",
			message: { role: "user", content: `Use ${apiToken} and ${SECRET} and ${ghToken}` },
		},
		{
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "bash",
			args: { env: `Bearer ${apiToken}`, pem },
		},
		{
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "bash",
			durationMs: 10,
			isError: false,
			result: { content: [{ type: "text", text: `found ${ghToken} and ${pem}` }] },
		},
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "bash",
				isError: false,
				timestamp: 1710000001000,
				durationMs: 10,
				content: [{ type: "text", text: `found ${ghToken}` }],
			},
		},
		{
			type: "message_end",
			message: {
				...RESPONSE,
				timestamp: 1710000002000,
				durationMs: 50,
				stopReason: "error",
				errorMessage: `failed with ${apiToken} and ${SECRET}`,
				content: [{ type: "text", text: `key=${pem}` }],
			},
		},
	];
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), events.map((event) => JSON.stringify(event)).join("\n"));
	exporter.send(
		1,
		{
			...ATTEMPT,
			repository: "octo/alpha",
			issueTitle: `Rotate ${ghToken}`,
			summary: `Removed ${apiToken}`,
		},
		record,
	);
	await until(() => posts.length === 1, "scrubbed trace");
	const body = posts[0]?.body ?? "";
	assert.doesNotMatch(
		body,
		new RegExp([SECRET, apiToken, ghToken, "BEGIN RSA PRIVATE KEY", "MIIEowIBAAKCAQEAtest"].join("|")),
	);
	const spans = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
	assert.equal(spans.length, 3);
	const rootFields = fieldsOf(spans[0]);
	assert.equal(rootFields[`${PREFIX}issueTitle`], "Rotate [removed]");
	const rootInput = JSON.parse(String(rootFields["langfuse.trace.input"]));
	assert.equal(rootInput.prompt, "Use [removed] and [removed] and [removed]");
	const rootOutput = JSON.parse(String(rootFields["langfuse.trace.output"]));
	assert.equal(rootOutput.summary, "Removed [removed]");
	const toolInput = JSON.parse(String(fieldsOf(spans[2])["langfuse.observation.input"]));
	assert.equal(toolInput.env, "Bearer [removed]");
	assert.doesNotMatch(toolInput.pem, /BEGIN RSA PRIVATE KEY/);
});
