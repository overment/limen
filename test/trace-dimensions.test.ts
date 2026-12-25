import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_OUTPUT_FILE } from "../extension/record.ts";
import { type Attempt, traceOf } from "../host/attempt-trace.ts";
import { receiver, SECRET } from "./langfuse-receiver.ts";
import { until } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const OBS = "langfuse.observation.";
const META = `${OBS}metadata.`;
const TRACE = "langfuse.trace.metadata.";
const RELEASE = "a1".repeat(20);
const START = {
	release: RELEASE,
	issueDigest: "a1".repeat(32),
	fixedPromptDigest: "b2".repeat(32),
	initialHead: RELEASE,
	trigger: "comment",
	workspaceReadyAt: 1000,
	nodeVersion: "v24.1.0",
};
const MEASUREMENT = {
	start: { ...START, project: "shared-app" },
	publisher: "other-publisher",
	workerOutcome: "ready",
	ownerHold: false,
	base: undefined,
	candidate: undefined,
	reviewedHead: undefined,
	branch: undefined,
	pullRequest: undefined,
	sandbox: undefined,
};
const ATTEMPT: Attempt = {
	issue: 7,
	attempt: 1,
	role: "builder",
	machine: "desk",
	model: "fake/model off",
	started: 1000,
	endedAt: 2000,
	outcome: "ready",
};

type Attribute = { key: string; value: { stringValue?: string; arrayValue?: { values: { stringValue: string }[] } } };
type Span = { traceId: string; parentSpanId?: string; spanId: string; attributes: Attribute[] };

function rowsOf(body: string | undefined) {
	assert.ok(body);
	assert.doesNotMatch(body, /private-key|private-complaint|raw-session-id|private-path/);
	const spans: Span[] = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
	return spans.map(({ traceId, parentSpanId, spanId, attributes }) => {
		const fields = Object.fromEntries(attributes.map(({ key, value }) => [key, value.stringValue]));
		assert.equal(Object.keys(fields).length, attributes.length);
		const tags = attributes.find(({ key }) => key === "langfuse.trace.tags")?.value.arrayValue?.values;
		return { traceId, parentSpanId, spanId, fields, tags: tags?.map(({ stringValue }) => stringValue) ?? [] };
	});
}

type Row = ReturnType<typeof rowsOf>[number];

function totals(rows: Row[]) {
	const result = { generations: 0, tokens: 0, priced: 0, cost: 0, tools: 0 };
	for (const { fields } of rows) {
		const usage = fields[`${OBS}usage_details`];
		const cost = fields[`${OBS}cost_details`];
		if (fields[`${OBS}type`] === "generation") {
			assert.ok(usage);
			result.generations++;
			result.tokens += JSON.parse(usage).total;
			if (cost) {
				result.priced++;
				result.cost += JSON.parse(cost).total;
				assert.equal(fields[`${META}costSource`], "pi-estimate");
			}
		} else {
			assert.equal(usage, undefined);
			assert.equal(cost, undefined);
			assert.equal(fields[`${META}costSource`], undefined);
			result.tools += Number(fields[`${OBS}type`] === "tool");
		}
	}
	return result;
}

function outputOf(n: number) {
	const record = tempFolderOfATest("dimensions-");
	const cost = { input: n / 8, output: 0, cacheRead: 0, cacheWrite: 0, total: n / 8 };
	const message = {
		role: "assistant",
		provider: "fake",
		model: "model",
		timestamp: 1100,
		durationMs: 100,
		usage: { input: n, output: 1, totalTokens: n + 1, cacheRead: 0, cacheWrite: 0, cost: n === 2 ? undefined : cost },
	};
	const events = [
		{ type: "message_end", message },
		{ type: "tool_execution_end", toolName: "complain", durationMs: 10, result: "private-complaint", isError: false },
	];
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), events.map((event) => JSON.stringify(event)).join("\n"));
	return record;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function checkIdentity(rows: Row[], id: number, run: Attempt, project: string) {
	const [root, ...children] = rows;
	assert.ok(root);
	const session = `github:${id}:7`;
	const hash = digest(`${session}:${run.role}:${run.attempt}`);
	assert.equal(root.traceId, hash.slice(0, 32));
	assert.equal(root.spanId, hash.slice(32, 48));
	const identity = {
		host: run.machine,
		project,
		repository: run.repository,
		issue: "7",
		role: run.role,
		attempt: String(run.attempt),
		run: run.run,
		build: run.build,
	};
	const tags = [
		`device:${run.machine}`,
		`project:${project}`,
		`repo:${run.repository?.toLowerCase()}`,
		`role:${run.role}`,
	];
	assert.deepEqual(root.tags, [run.repository, run.machine, run.role, "comment", "off", run.outcome, ...tags]);
	for (const [key, value] of Object.entries(identity)) {
		assert.equal(root.fields[TRACE + key], value);
	}
	for (const row of rows) {
		assert.equal(row.fields["session.id"], session);
		assert.equal(row.fields["langfuse.release"], run.build === "a1a1a1a" ? RELEASE : undefined);
		for (const [key, value] of Object.entries(identity)) {
			assert.equal(row.fields[META + key], value);
		}
	}
	for (const child of children) {
		const kind = child.fields[`${OBS}type`] === "generation" ? "response" : "tool";
		assert.equal(child.traceId, root.traceId);
		assert.equal(child.parentSpanId, root.spanId);
		assert.equal(child.spanId, digest(`${root.traceId}:${kind}:0`).slice(0, 16));
		assert.deepEqual(child.tags, tags);
	}
}

test("observation filters recover the same usage, estimates and tools as joining to agents by trace ID", async (t) => {
	const { exporter, posts } = await receiver(t);
	const first = {
		...ATTEMPT,
		repository: "Org/API",
		run: "API-7-builder-1",
		build: "a1a1a1a",
		measurement: MEASUREMENT,
	};
	const review = {
		...first,
		machine: "laptop",
		role: "reviewer",
		run: "API-7-reviewer-2",
		attempt: 2,
		outcome: "approve",
	} as const;
	const web = { ...first, repository: "Org/Web", run: "Web-7-builder-1", build: "bbb2222" };
	const other = { ...web, repository: "Other/Web", measurement: { ...MEASUREMENT, start: START } };
	const fixtures = [
		[1, first, "shared-app"],
		[1, review, "shared-app"],
		[2, web, "shared-app"],
		[3, other, "other/web"],
	] as const;
	for (const [i, [id, run]] of fixtures.entries()) {
		exporter.send(id, run, outputOf(i + 1));
		await until(() => posts.length === i + 1, "synthetic attempt");
	}
	const batches = posts.map(({ body }) => rowsOf(body));
	const rows = batches.flat();
	const children = rows.filter((row) => row.parentSpanId);
	const roots = new Map(rows.filter((row) => !row.parentSpanId).map((row) => [row.traceId, row.fields]));
	assert.equal(roots.size, 4);
	assert.deepEqual(totals(rows), { generations: 4, tokens: 14, priced: 3, cost: 1, tools: 4 });
	const filters = [
		["host", "device:desk"],
		["project", "project:shared-app"],
		["project", "project:other/web"],
		["repository", "repo:org/api"],
		["role", "role:reviewer"],
	] as const;
	for (const [key, tag] of filters) {
		const matches = (value?: string) => value?.toLowerCase() === tag.split(":")[1];
		const joined = totals(children.filter(({ traceId }) => matches(roots.get(traceId)?.[TRACE + key])));
		const direct = totals(children.filter(({ fields }) => matches(fields[META + key])));
		const tagged = totals(children.filter(({ tags }) => tags.includes(tag)));
		assert.ok(joined.generations > 0);
		assert.deepEqual(direct, joined, key);
		assert.deepEqual(tagged, joined, tag);
	}
	for (const [i, [id, run, project]] of fixtures.entries()) {
		checkIdentity(batches[i] ?? [], id, run, project);
	}
});

test("the root names the engine profile of a run that had one, and no other attempt gets the field", () => {
	const profileOf = (engineProfile?: string) =>
		rowsOf(traceOf(1, { ...ATTEMPT, measurement: { ...MEASUREMENT, engineProfile } }))[0]?.fields[
			`${TRACE}engineProfile`
		];
	assert.deepEqual([profileOf("deep"), profileOf(), profileOf("two words")], ["deep", undefined, undefined]);
});

test("legacy attempts keep only known dimensions, even without measurement or repository", () => {
	for (const run of [ATTEMPT, { ...ATTEMPT, measurement: { ...MEASUREMENT, start: undefined } }]) {
		const rows = rowsOf(traceOf(1, run, { tools: [{ name: "read", start: 1100, end: 1200, isError: false }] }));
		assert.equal(rows.length, 2);
		for (const { fields, tags } of rows) {
			assert.deepEqual(
				tags.filter((tag) => tag.includes(":")),
				["device:desk", "role:builder"],
			);
			assert.equal(fields[`${META}host`], "desk");
			for (const key of ["repository", "project", "build", "run"]) {
				assert.equal(fields[META + key], undefined);
			}
			assert.equal(fields["langfuse.release"], undefined);
		}
	}
});

test("invalid or secret worker fields never become filter values, even with a known publisher", () => {
	const run = {
		...ATTEMPT,
		machine: SECRET,
		repository: `Org/${SECRET}`,
		run: "/private-path",
		build: "unknown",
		measurement: { ...MEASUREMENT, start: START },
	};
	const usage = { tools: [{ name: "read", start: 1100, end: 1200, isError: false }] };
	const [root, child] = rowsOf(traceOf(1, run, usage, [SECRET]));
	assert.ok(root && child);
	assert.deepEqual(child.tags, ["role:builder"]);
	for (const key of ["host", "project", "repository", "run", "build"]) {
		assert.equal(root.fields[TRACE + key], undefined);
		assert.equal(child.fields[META + key], undefined);
	}
});

test("untrusted start metadata cannot replace identity or spread private root content to children", () => {
	for (const project of ["../private-path", "role:reviewer", SECRET, "x".repeat(500)]) {
		const start = { ...START, project, host: "imposter", sessionPath: "/private-path", piId: "raw-session-id" };
		const run = {
			...ATTEMPT,
			repository: "Org/Name",
			issueTitle: "private-title",
			summary: "private-summary",
			measurement: { ...MEASUREMENT, start },
		};
		const usage = { userPrompt: "private-prompt", tools: [{ name: "read", start: 1100, end: 1200, isError: false }] };
		const [root, child] = rowsOf(traceOf(1, run, usage, [SECRET]));
		assert.ok(root && child);
		assert.equal(root.fields[`${TRACE}project`], "org/name");
		assert.equal(root.fields[`${TRACE}host`], "desk");
		assert.deepEqual(child.tags, ["device:desk", "project:org/name", "repo:org/name", "role:builder"]);
		assert.doesNotMatch(JSON.stringify(child), /private-|imposter|other-publisher|issueDigest|trace.metadata/);
	}
});
