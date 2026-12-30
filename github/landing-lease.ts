import { hash, randomUUID } from "node:crypto";
import { repeatedKeys } from "../extension/references.ts";
import { oneObjectOrItsFault } from "./api-json.ts";
import {
	commitThatHolds,
	type LockPlace,
	lockReference,
	messageOfLease,
	NO_LOCK,
	remoteReferences,
	shaOfReference,
	writeWithALease,
} from "./claim.ts";
import { branchName } from "./names.ts";
import type { NewestBase } from "./poll.ts";

export const LANDING_LEASE = "refs/limen/landing";
export const LANDING_MS = 5 * 60_000;
const MOST_RECENT_FAILURES = 16;
const MOST_ATTEMPTS = 3;

type Failure = { readonly key: string; readonly attempts: number; readonly retryAt: number };
type State = { readonly machine: string; readonly expiresAt: number; readonly failures: readonly Failure[] };
export type LandingLease = State & { readonly sha: string; readonly key: string; readonly attempt: number };

function isFailure(value: unknown): value is Failure {
	return (
		!!value &&
		typeof value === "object" &&
		"key" in value &&
		typeof value.key === "string" &&
		/^[a-f0-9]{64}$/.test(value.key) &&
		"attempts" in value &&
		typeof value.attempts === "number" &&
		Number.isSafeInteger(value.attempts) &&
		value.attempts > 0 &&
		"retryAt" in value &&
		Number.isSafeInteger(value.retryAt)
	);
}

function readState(place: LockPlace, held: string): State {
	const message = messageOfLease(place, LANDING_LEASE, held);
	const fields = oneObjectOrItsFault(message);
	if (typeof fields !== "string" && !repeatedKeys(message, fields)) {
		const { machine, expiresAt, failures, id } = fields;
		if (
			typeof machine === "string" &&
			machine &&
			typeof id === "string" &&
			id &&
			Object.keys(fields).length === 4 &&
			typeof expiresAt === "number" &&
			Number.isSafeInteger(expiresAt) &&
			Array.isArray(failures) &&
			failures.length <= MOST_RECENT_FAILURES &&
			failures.every(isFailure)
		) {
			return { machine, expiresAt, failures };
		}
	}
	throw Error(`Cannot read ${LANDING_LEASE}; inspect the ref before removing it`);
}

function write(place: LockPlace, expected: string, { machine, expiresAt, failures }: State) {
	const message = JSON.stringify({ machine, expiresAt, failures, id: randomUUID() });
	const next = expiresAt || failures.length ? commitThatHolds(place, message) : NO_LOCK;
	const result = writeWithALease(place, LANDING_LEASE, expected, next);
	if (result.lock === "refused") {
		throw Error(`Another watch changed ${LANDING_LEASE}`);
	}
	return result.sha;
}

export function claimLanding(place: LockPlace, machine: string, key: string, now: number): LandingLease | string {
	const held = shaOfReference(place, LANDING_LEASE);
	const prior = held === NO_LOCK ? undefined : readState(place, held);
	if (prior && prior.expiresAt > now) {
		return `landing held by ${prior.machine}`;
	}
	const failures = prior?.failures ?? [];
	const failed = failures.find((entry) => entry.key === key);
	if (failed && failed.attempts >= MOST_ATTEMPTS) {
		return `landing stopped after ${failed.attempts} failed checks; waiting for a different batch, base or build`;
	}
	if (failed && failed.retryAt > now) {
		return `landing deferred after ${failed.attempts} failed check(s) of this batch`;
	}
	const state = { machine, expiresAt: now + LANDING_MS, failures };
	const sha = write(place, held, state);
	return { ...state, sha, key, attempt: (failed?.attempts ?? 0) + 1 };
}

export function renewLanding(place: LockPlace, lease: LandingLease, now: number): LandingLease {
	if (now >= lease.expiresAt) {
		throw Error("Landing lease expired");
	}
	const next = { ...lease, expiresAt: now + LANDING_MS };
	return { ...next, sha: write(place, lease.sha, next) };
}

export function confirmLanding(
	place: LockPlace,
	lease: LandingLease,
	issue: number,
	base: NewestBase,
	now: () => number,
) {
	const lock = lockReference(issue);
	const ref = `refs/heads/${base.branch}`;
	const at = remoteReferences(place, LANDING_LEASE, ref, lock);
	if (now() >= lease.expiresAt || at(LANDING_LEASE) !== lease.sha || at(ref) !== base.commit || at(lock) !== NO_LOCK) {
		throw Error(`Landing lease, ${base.branch} or the lock of #${issue} changed`);
	}
}

export function reserveIntegration(
	place: LockPlace,
	lease: LandingLease,
	base: NewestBase,
	heads: readonly { readonly issue: number; readonly pullRequest: number; readonly head: string }[],
	now: () => number,
) {
	const pairs = heads
		.toSorted((a, b) => a.pullRequest - b.pullRequest)
		.map(({ pullRequest, head }) => [pullRequest, head]);
	const reference = `refs/limen/integrated/${hash("sha256", JSON.stringify(pairs))}`;
	const branch = (issue: number) => `refs/heads/${branchName(issue)}`;
	const refs = heads.flatMap(({ issue }) => [branch(issue), lockReference(issue)]);
	const ref = `refs/heads/${base.branch}`;
	const at = remoteReferences(place, LANDING_LEASE, ref, reference, ...refs);
	if (
		at(ref) !== base.commit ||
		heads.some(({ issue, head }) => at(branch(issue)) !== head || at(lockReference(issue)))
	) {
		throw Error("The batch changed before integration");
	}
	if (at(LANDING_LEASE) !== lease.sha || now() >= lease.expiresAt || at(reference) !== NO_LOCK) {
		throw Error("Landing lease lost or integration already reserved for these heads");
	}
	const receipt = commitThatHolds(place, `Landing integration ${lease.key} ${randomUUID()}`);
	if (writeWithALease(place, reference, NO_LOCK, receipt).lock !== "written") {
		throw Error("Another watch reserved integration for these heads");
	}
}

export function releaseLanding(place: LockPlace, lease: LandingLease, outcome: "cancelled" | "passed" | number) {
	const { key, attempt, machine } = lease;
	const failures = lease.failures.filter((entry) => outcome === "cancelled" || entry.key !== key);
	if (typeof outcome === "number") {
		failures.push({ key, attempts: attempt, retryAt: outcome });
	}
	write(place, lease.sha, { machine, expiresAt: 0, failures: failures.slice(-MOST_RECENT_FAILURES) });
}
