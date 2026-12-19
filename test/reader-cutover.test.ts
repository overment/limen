import assert from "node:assert/strict";
import { test } from "node:test";

const additions = ["stop", "end", "partial", "question", "prelaunch", "checks", "input-ids", "last-release"];
const releases = new Map([
	["ordinary", ["claim", "mark"]],
	["hypothetical-reader", ["claim", "mark", ...additions]],
]);

type Peer = { readonly reader: string; readonly access: "serving" | "offline" | "excluded" | "unknown" };
type Inventory = {
	readonly peers: readonly Peer[];
	readonly complete: boolean;
	readonly writersStopped: boolean;
	readonly locks: readonly string[];
	readonly durable: readonly string[];
	readonly pending: readonly string[];
	readonly proposed: readonly string[];
};

function rehearse(inventory: Inventory) {
	const { peers, complete, writersStopped, locks, proposed } = inventory;
	if (!complete || !writersStopped || !peers.some((peer) => peer.access === "serving")) {
		return "refuse: stop writers and establish complete coverage";
	}
	if (locks.length) {
		return "refuse: drain or reconcile active claims";
	}
	const required = new Set(["claim", "mark", ...proposed, ...inventory.durable, ...inventory.pending]);
	for (const peer of peers) {
		if (peer.access === "excluded") {
			continue;
		}
		const supported = releases.get(peer.reader);
		if (!supported || peer.access === "unknown") {
			return "refuse: verify or exclude unknown reader";
		}
		for (const capability of required) {
			if (!supported.includes(capability)) {
				return `refuse: ${peer.reader} cannot preserve ${capability}`;
			}
		}
	}
	return "compatible in fixture only";
}

const old = { reader: "ordinary", access: "serving" } as const;
const next = { reader: "hypothetical-reader", access: "serving" } as const;
const quiet: Inventory = {
	peers: [old],
	complete: true,
	writersStopped: true,
	locks: [],
	durable: ["mark"],
	pending: [],
	proposed: [],
};

test("reader-first: install readers with writers off; offline is not exclusion", () => {
	const mixed = { ...quiet, peers: [next, old] };
	assert.equal(rehearse(mixed), "compatible in fixture only");
	for (const capability of additions) {
		const writing = { ...mixed, proposed: [capability] };
		for (const access of ["serving", "offline"] as const) {
			assert.equal(
				rehearse({ ...writing, peers: [next, { ...old, access }] }),
				`refuse: ordinary cannot preserve ${capability}`,
			);
		}
		const excluded = { ...old, access: "excluded" } as const;
		assert.equal(rehearse({ ...writing, peers: [next, excluded] }), "compatible in fixture only");
		assert.equal(rehearse({ ...writing, peers: [next, next] }), "compatible in fixture only");
	}
});

test("rollback: empty locks and disabled writers do not remove durable history or pending effects", () => {
	assert.equal(rehearse(quiet), "compatible in fixture only");
	for (const capability of additions) {
		for (const location of ["durable", "pending"] as const) {
			const restart = { ...quiet, [location]: [capability] };
			const before = structuredClone(restart);
			assert.equal(rehearse(restart), `refuse: ordinary cannot preserve ${capability}`);
			assert.equal(rehearse({ ...restart, peers: [next] }), "compatible in fixture only");
			assert.deepEqual(restart, before);
		}
	}
});

test("the rehearsal refuses uncertain coverage, live writers, active claims and unknown formats", () => {
	const candidate = { ...quiet, peers: [next] };
	for (const change of [
		{ complete: false },
		{ writersStopped: false },
		{ locks: ["claim"] },
		{ peers: [] },
		{ peers: [next, { ...old, access: "unknown" }] },
		{ peers: [next, { ...old, reader: "unverified" }] },
		{ proposed: ["unknown-capability"] },
		{ durable: ["unknown-field"] },
		{ pending: ["unknown-format"] },
	] as const) {
		assert.match(rehearse({ ...candidate, ...change }), /^refuse:/);
	}
});
