import assert from "node:assert/strict";
import { test } from "node:test";
import { createLock, readLocks, shaOfReference } from "../github/claim.ts";
import {
	claimLanding,
	confirmLanding,
	LANDING_LEASE,
	LANDING_MS,
	releaseLanding,
	renewLanding,
	reserveIntegration,
} from "../github/landing-lease.ts";
import { lockOf, lockWorld } from "./lock-world.ts";

const now = 1_800_000_000_000;
const key = "a".repeat(64);

test("a renewed lease excludes another watch; after takeover the old watch can neither land nor release", (t) => {
	const world = lockWorld(t);
	const first = world.placeOf("studio");
	const second = world.placeOf("lab");
	const lease = claimLanding(first, "studio", key, now);
	assert.ok(typeof lease === "object");
	assert.deepEqual(readLocks(second), { locks: [], bad: [] });
	const main = world.inTheRemote(["commit-tree", first.emptyTree], "first");
	world.inTheRemote(["update-ref", "refs/heads/main", main]);
	const renewed = renewLanding(first, lease, now + 1000);
	const at = now + LANDING_MS;
	assert.match(String(claimLanding(second, "lab", key, at)), /held by studio/);
	const base = { branch: "main", commit: main };
	confirmLanding(first, renewed, 5, base, () => at);
	assert.throws(() => confirmLanding(first, renewed, 5, base, () => renewed.expiresAt), /lease/);
	assert.throws(() => confirmLanding(first, renewed, 5, { ...base, commit: lease.sha }, () => at), /main/);
	createLock(second, 5, lockOf("lab", renewed.expiresAt));
	assert.throws(() => confirmLanding(first, renewed, 5, base, () => at), /lock/);
	const next = claimLanding(second, "lab", key, renewed.expiresAt);
	assert.ok(typeof next === "object");
	assert.throws(() => confirmLanding(first, renewed, 6, base, () => at), /lease/);
	assert.throws(() => releaseLanding(first, renewed, "passed"), /Another watch/);
	assert.equal(shaOfReference(first, LANDING_LEASE), next.sha);
	releaseLanding(second, next, "passed");
	assert.equal(shaOfReference(first, LANDING_LEASE), "");
	world.inTheRemote(["update-ref", LANDING_LEASE, main]);
	assert.throws(() => claimLanding(second, "lab", key, renewed.expiresAt), /Cannot read/);
	assert.equal(shaOfReference(first, LANDING_LEASE), main);
});

test("integration is spent before launch, even after a crash, expiry and a different base on another watch", (t) => {
	const world = lockWorld(t);
	const first = world.placeOf("studio");
	const second = world.placeOf("lab");
	const commit = (name: string) => world.inTheRemote(["commit-tree", first.emptyTree], name);
	const base = { branch: "trunk", commit: commit("base") };
	const head = commit("head");
	world.inTheRemote(["update-ref", "refs/heads/trunk", base.commit]);
	world.inTheRemote(["update-ref", "refs/heads/run/5", head]);
	const heads = [{ issue: 5, pullRequest: 8, head }];
	const lease = claimLanding(first, "studio", key, now);
	assert.ok(typeof lease === "object");
	reserveIntegration(first, lease, base, heads, () => now);
	assert.throws(() => reserveIntegration(first, lease, base, heads, () => now), /already reserved/);
	const moved = { ...base, commit: commit("base moved") };
	world.inTheRemote(["update-ref", "refs/heads/trunk", moved.commit]);
	const later = claimLanding(second, "lab", "b".repeat(64), lease.expiresAt);
	assert.ok(typeof later === "object");
	assert.throws(() => reserveIntegration(second, later, moved, heads, () => lease.expiresAt), /already reserved/);
	const changed = commit("new head");
	world.inTheRemote(["update-ref", "refs/heads/run/5", changed]);
	reserveIntegration(second, later, moved, [{ issue: 5, pullRequest: 8, head: changed }], () => lease.expiresAt);
});

test("a failure budget crosses watches and stops at three, but does not reserve the lane against another batch", (t) => {
	const world = lockWorld(t);
	const first = world.placeOf("studio");
	const second = world.placeOf("lab");
	for (const attempt of [1, 2, 3]) {
		const time = now + attempt * 1000;
		const lease = claimLanding(first, "studio", key, time);
		assert.ok(typeof lease === "object");
		assert.equal(lease.attempt, attempt);
		releaseLanding(first, lease, time + 1000);
		assert.match(String(claimLanding(second, "lab", key, time + 999)), /deferred|stopped/);
	}
	const other = claimLanding(second, "lab", "b".repeat(64), now + 4000);
	assert.ok(typeof other === "object");
	releaseLanding(second, other, "passed");
	assert.match(String(claimLanding(second, "lab", key, now + LANDING_MS)), /after 3 failed/);
});
