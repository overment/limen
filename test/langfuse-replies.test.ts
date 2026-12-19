import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { type TestContext, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { traceLane } from "../host/langfuse.ts";
import { DEADLINE_MS, type Offer } from "../host/langfuse-transport.ts";

function queue(t: TestContext) {
	const { port1, port2 } = new MessageChannel();
	const sent: number[] = [];
	const diagnostics: string[] = [];
	const results = new Map<number, string>();
	const worker = Object.assign(new EventEmitter(), {
		postMessage: (offer: Offer) => sent.push(offer.id),
		terminate: async () => 0,
		unref() {},
	});
	let now = 10000;
	t.mock.method(performance, "now", () => now);
	const lane = traceLane(worker, (line) => diagnostics.push(line), port1);
	t.after(() => {
		lane.stop();
		port2.close();
	});
	const offer = (attempt: number) => {
		const run = {
			issue: 1,
			attempt,
			machine: "desk",
			model: undefined,
			started: 1000,
			endedAt: 2000,
			outcome: "ready",
		};
		lane.send(1, { ...run, role: "builder" }, undefined, {
			offeredAt: now,
			settled(reason) {
				assert.equal(results.has(attempt), false);
				results.set(attempt, reason ?? "delivered");
			},
		});
	};
	const ack = (id: number, result = "delivered") => port2.postMessage({ id, result, settledAt: now });
	return { offer, ack, sent, results, diagnostics, stall: () => (now += DEADLINE_MS + 1) };
}

test("an acknowledgement already queued during a parent stall frees a place before the next offer", (t) => {
	const { offer, ack, stall, results, sent } = queue(t);
	offer(1);
	offer(2);
	ack(2);
	ack(1);
	stall();
	offer(3);
	assert.deepEqual(sent, [1, 2, 3]);
	assert.equal(results.get(1), "delivered");
	assert.equal(results.get(2), "delivered");
	assert.equal(results.has(3), false);
});

test("one unacknowledged expiry still refuses the next offer, and a late success is not a delivery", (t) => {
	const { offer, ack, stall, results, sent } = queue(t);
	offer(1);
	offer(2);
	ack(1);
	stall();
	offer(3);
	assert.equal(results.get(1), "delivered");
	assert.equal(results.get(3), "draining (not submitted)");
	ack(2);
	offer(4);
	assert.equal(results.get(2), "timeout (worker; delivery unknown)");
	assert.deepEqual(sent, [1, 2, 3]);
	assert.equal(results.has(4), false);
});

test("an invalid queued result closes the lane without admitting a replacement or reporting private text", (t) => {
	const { offer, ack, stall, results, sent, diagnostics } = queue(t);
	offer(1);
	ack(1, "private-text");
	stall();
	offer(2);
	assert.equal(results.get(1), "invalid reply (delivery unknown)");
	assert.equal(results.get(2), "closed (not submitted)");
	assert.deepEqual(sent, [1]);
	assert.doesNotMatch(diagnostics.join(""), /private-text/);
});
