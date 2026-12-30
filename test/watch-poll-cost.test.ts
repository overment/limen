import assert from "node:assert/strict";
import { test } from "node:test";
import type { Exec } from "../host/exec.ts";
import { watchCommand } from "../host/watch.ts";
import { pollCostsOf } from "../host/watch-poll-cost.ts";
import { fieldOf, ok, pollOf, requestOf, requestsOf } from "./fake-gh.ts";
import { ALPHA, BETA, watchWorld } from "./watch-world.ts";

const START = "2026-12-11T09:59:30.000Z";
const hourly = (lines: readonly string[]) => lines.filter((line) => line.startsWith("Poll costs for "));
const partial = (repository: string, hour: string) =>
	`Poll costs for ${repository}, UTC hour 2026-12-11T${hour}:00:00.000Z (partial hour, watch started ${START}):`;

test("the watch reports completed polls by repository and UTC hour, including unchanged costs but not failed pages", async () => {
	const world = watchWorld([ALPHA, BETA]);
	world.writeConfig({ repositories: [ALPHA, BETA], limits: { mostReviewRounds: 3 } });
	const alpha = world.githubOf(ALPHA);
	for (let number = 1; number <= 101; number += 1) {
		alpha.addIssue({ number, title: "Private title" });
	}

	const gh: Exec = (call) => {
		const answer = world.parts.gh(call);
		if (answer.status !== 0 || requestOf(call) !== pollOf(ALPHA)) {
			return answer;
		}
		const page = JSON.parse(answer.stdout);
		const later = fieldOf(call.argv, "issuesAfter", call.stdin);
		if (later && world.ticks.length === 2) {
			page.data.repository.issues.nodes = null;
		}
		page.data.rateLimit.cost = later ? 3 : 2;
		return ok(page);
	};
	let time = Date.parse(START);
	world.afterEachTick.push((tick) => {
		if (tick.number === 3) {
			time = Date.parse("2026-12-11T10:00:00Z");
		}
		if (tick.number === 4) {
			world.controller.abort();
		}
	});
	assert.equal(await watchCommand([], { ...world.parts, gh, now: () => time }, world.controller.signal), 0);
	const polls = [pollOf(ALPHA), pollOf(ALPHA), pollOf(BETA)];
	assert.deepEqual(
		world.ticks.slice(1).map((tick) => requestsOf(tick.calls)),
		[polls, polls, polls],
	);
	const firstPages = world.calls.filter(
		(call) => requestOf(call) === pollOf(ALPHA) && !fieldOf(call.argv, "issuesAfter", call.stdin),
	);
	assert.deepEqual(
		firstPages.map((call) => fieldOf(call.argv, "issueSize", call.stdin)),
		["100", "67", "67", "67"],
		"the next poll uses the size of the last successful poll, even after a failure",
	);
	const failed = "1 partial or failed poll(s), points and requests unknown.";
	const noneFailed = "0 partial or failed poll(s).";
	assert.deepEqual(hourly(world.lines), [
		`${partial(ALPHA, "09")} 2 successful poll(s), 10 GraphQL point(s) in 4 request(s); ${failed}`,
		`${partial(BETA, "09")} 3 successful poll(s), 3 GraphQL point(s) in 3 request(s); ${noneFailed}`,
		`${partial(ALPHA, "10")} 1 successful poll(s), 5 GraphQL point(s) in 2 request(s); ${noneFailed}`,
		`${partial(BETA, "10")} 1 successful poll(s), 1 GraphQL point(s) in 1 request(s); ${noneFailed}`,
	]);
	assert.equal(world.lines.filter((line) => line.includes("costs 5 GraphQL point(s) in 2 request(s)")).length, 1);
	assert.match(world.lines[0] ?? "", /mostReviewRounds=3, mostRunsForOneIssue=8; one tick each/);
});

test("a partial response is unknown, and a restart in the same hour starts its own count", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], limits: { mostRunsForOneIssue: 5 } });
	const gh: Exec = (call) => {
		const answer = world.parts.gh(call);
		return requestOf(call) === pollOf(ALPHA) ? ok({ ...JSON.parse(answer.stdout), errors: [{}] }) : answer;
	};
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			world.controller.abort();
		}
	});
	const now = () => Date.parse(START);
	assert.equal(await watchCommand([], { ...world.parts, gh, now }, world.controller.signal), 0);
	assert.match(world.lines[0] ?? "", /mostReviewRounds=2, mostRunsForOneIssue=5; one tick each/);
	assert.deepEqual(hourly(world.lines), [
		`${partial(ALPHA, "09")} 0 successful poll(s); 1 partial or failed poll(s), points and requests unknown.`,
	]);
	const next = new AbortController();
	world.afterEachTick.push(() => next.abort());
	const later = () => Date.parse("2026-12-11T09:59:45Z");
	assert.equal(await watchCommand([], { ...world.parts, now: later }, next.signal), 0);
	const lines = hourly(world.lines);
	assert.equal(lines.length, 2);
	assert.match(lines[1] ?? "", /partial hour, watch started 2026-12-11T09:59:45\.000Z\): 1 successful poll/);
	assert.match(lines[1] ?? "", /1 GraphQL point\(s\) in 1 request\(s\); 0 partial or failed poll\(s\)\.$/);
});

test("an hour closes even without another poll; empty hours add no measurements and removal ends a partial hour", () => {
	const lines: string[] = [];
	let time = Date.parse(START);
	const polls = pollCostsOf(
		() => time,
		(line) => lines.push(line),
	);
	const watched = new Map([[ALPHA, true]]);
	polls.observe(ALPHA, { cost: 1, requests: 1 });
	polls.reportThroughTick(watched);
	assert.equal(lines.length, 0);
	time = Date.parse("2026-12-11T10:01:00Z");
	polls.reportThroughTick(watched);
	assert.equal(lines.length, 1);
	polls.observe(ALPHA, { cost: 7, requests: 2 });
	time = Date.parse("2026-12-11T12:15:00Z");
	polls.reportThroughTick(watched);
	assert.equal(lines.length, 2);
	assert.match(lines[1] ?? "", /UTC hour 2026-12-11T10:00:00\.000Z \(watch started/);
	polls.observe(ALPHA, { cost: 3, requests: 1 });
	watched.delete(ALPHA);
	polls.reportThroughTick(watched);
	assert.equal(lines.length, 3);
	assert.ok(lines[2]?.startsWith(partial(ALPHA, "12")));
	polls.reportThroughTick();
	assert.equal(lines.length, 3);
});
