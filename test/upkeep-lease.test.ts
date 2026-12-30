import assert from "node:assert/strict";
import { test } from "node:test";
import { readLocks } from "../github/claim.ts";
import { stillHoldsTheUpkeepLease, takeTheUpkeepLease, UPKEEP_LEASE } from "../github/upkeep-lease.ts";
import { lockWorld } from "./lock-world.ts";

const NOW = 1_800_000_000_000;
const LEASE_MS = 300_000;

test("one machine takes the lease of the upkeep issues, a second one is refused until it expires, and then the first one no longer holds it", (t) => {
	const world = lockWorld(t);
	const [studio, laptop] = [world.placeOf("studio"), world.placeOf("laptop")];
	const first = takeTheUpkeepLease(studio, { machine: "studio", expiresAt: NOW + LEASE_MS }, NOW);
	assert.ok(typeof first === "object");
	assert.equal(stillHoldsTheUpkeepLease(studio, first, NOW + LEASE_MS - 1), true);
	const early = { machine: "laptop", expiresAt: NOW + LEASE_MS + 1 };
	assert.match(String(takeTheUpkeepLease(laptop, early, NOW + 1)), /^the machine studio opened or tried to open/);
	const later = NOW + LEASE_MS;
	const second = takeTheUpkeepLease(laptop, { machine: "laptop", expiresAt: later + LEASE_MS }, later);
	assert.ok(typeof second === "object");
	assert.equal(stillHoldsTheUpkeepLease(studio, first, NOW + 1), false);
	assert.equal(stillHoldsTheUpkeepLease(laptop, second, later + LEASE_MS), false);
});

test("the lease is outside the references of the runs, so no reader of the locks sees it; a lease with other data stays until a person deletes it", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	takeTheUpkeepLease(studio, { machine: "studio", expiresAt: NOW }, 0);
	assert.deepEqual(readLocks(studio), { locks: [], bad: [] });
	const made = world.inTheRemote(["commit-tree", studio.emptyTree], "not our data");
	world.inTheRemote(["update-ref", UPKEEP_LEASE, made]);
	assert.match(String(takeTheUpkeepLease(studio, { machine: "studio", expiresAt: NOW }, 0)), /a person has to delete/);
	assert.ok(world.referencesOfTheRemote().includes(made));
});
