import { type Fields, fieldsOf, listOf, textIn } from "./api-json.ts";
import { sameName } from "./names.ts";
import type { Observation } from "./poll.ts";

type Watch = {
	readonly repository: string;
	readonly taskOwnerId?: number | undefined;
	readonly targetBranch?: string | undefined;
};
const WHAT = "the watch poll";

function checkConnection(connection: Fields | undefined, seen: Set<number> | undefined) {
	if (!connection) {
		return;
	}
	const info = fieldsOf(connection.pageInfo, WHAT);
	const rows = listOf(connection.nodes, WHAT);
	if (typeof info.hasNextPage !== "boolean" || (info.hasNextPage && (!rows.length || !info.endCursor))) {
		throw new Error(`Incomplete page in ${WHAT}`);
	}
	if (!seen) {
		return;
	}
	for (const row of rows) {
		const { number } = fieldsOf(row, WHAT);
		if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0 || seen.has(number)) {
			throw new Error(`Unknown or repeated issue or pull request in ${WHAT}`);
		}
		seen.add(number);
	}
}

export function checkWatchPage({ repository, taskOwnerId, targetBranch }: Watch) {
	let first: Fields | undefined;
	const seen = taskOwnerId ? new Set<number>() : undefined;
	return ({ repository: page, partial, issues, pulls }: Observation) => {
		first ??= page;
		const { visibility, databaseId } = page;
		if (
			visibility !== first.visibility ||
			!["PUBLIC", "PRIVATE", "INTERNAL"].includes(textIn(page, "visibility", WHAT))
		) {
			throw new Error(`Cannot confirm repository visibility in ${WHAT}`);
		}
		if (partial || !sameName(textIn(page, "nameWithOwner", WHAT), repository)) {
			throw new Error(`Cannot confirm ${repository} in ${WHAT}`);
		}
		if (targetBranch && visibility !== "PRIVATE") {
			throw new Error(`Target ${targetBranch} requires a private repository.`);
		}
		checkConnection(issues, seen);
		checkConnection(pulls, seen);
		if (!taskOwnerId) {
			if (visibility !== "PRIVATE") {
				throw new Error(`Set taskOwnerIds for ${repository} before watching a non-private repository`);
			}
			return;
		}
		if (
			typeof databaseId !== "number" ||
			!Number.isSafeInteger(databaseId) ||
			databaseId <= 0 ||
			databaseId !== first.databaseId
		) {
			throw new Error(`Missing or inconsistent repository ID in ${WHAT}`);
		}
	};
}
