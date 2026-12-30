import { oneObjectOrItsFault } from "./api-json.ts";
import { commitThatHolds, type LockPlace, messageOfLease, NO_LOCK, shaOfReference, writeWithALease } from "./claim.ts";

export const UPKEEP_LEASE = "refs/limen/upkeep";

type Holder = { readonly machine: string; readonly expiresAt: number };
export type UpkeepLease = Holder & { readonly sha: string };

function holderIn(message: string): Holder | undefined {
	const fields = oneObjectOrItsFault(message);
	if (typeof fields === "string") {
		return undefined;
	}
	const { machine, expiresAt } = fields;
	return typeof machine === "string" && typeof expiresAt === "number" && Number.isFinite(expiresAt)
		? { machine, expiresAt }
		: undefined;
}

export function takeTheUpkeepLease(place: LockPlace, wanted: Holder, now: number): UpkeepLease | string {
	const held = shaOfReference(place, UPKEEP_LEASE);
	const holder = held === NO_LOCK ? undefined : holderIn(messageOfLease(place, UPKEEP_LEASE, held));
	if (held !== NO_LOCK && !holder) {
		return `${UPKEEP_LEASE} holds no machine and no time, so a person has to delete it`;
	}
	if (holder && holder.expiresAt > now) {
		return `the machine ${holder.machine} opened or tried to open an upkeep issue a moment ago`;
	}
	const { machine, expiresAt } = wanted;
	const written = writeWithALease(
		place,
		UPKEEP_LEASE,
		held,
		commitThatHolds(place, JSON.stringify({ machine, expiresAt })),
	);
	return written.lock === "written" ? { ...wanted, sha: written.sha } : "another machine took it first";
}

export const stillHoldsTheUpkeepLease = (place: LockPlace, lease: UpkeepLease, now: number) =>
	now < lease.expiresAt && shaOfReference(place, UPKEEP_LEASE) === lease.sha;
