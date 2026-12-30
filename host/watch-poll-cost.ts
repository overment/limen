import type { Poll } from "../github/poll.ts";

const HOUR_MS = 3_600_000;
const hourOf = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;
const stamp = (at: number) => new Date(at).toISOString();
const empty = (since: number) => ({ since, successful: 0, cost: 0, requests: 0, failed: 0 });

type Totals = ReturnType<typeof empty>;
export type ObservePoll = (repository: string, poll: Pick<Poll, "cost" | "requests"> | undefined) => void;

function report(repository: string, totals: Totals, started: string, until: number) {
	const { since, successful, cost, requests, failed } = totals;
	const hour = hourOf(since);
	const partial = since !== hour || until < hour + HOUR_MS;
	const period = `${partial ? "partial hour, " : ""}watch started ${started}`;
	const measured = successful ? `, ${cost} GraphQL point(s) in ${requests} request(s)` : "";
	const unknown = failed ? ", points and requests unknown" : "";
	return [
		`Poll costs for ${repository}, UTC hour ${stamp(hour)} (${period}):`,
		`${successful} successful poll(s)${measured}; ${failed} partial or failed poll(s)${unknown}.`,
	].join(" ");
}

export function pollCostsOf(now: () => number, print: (line: string) => void) {
	const started = stamp(now());
	const totals = new Map<string, Totals>();
	function closeHour(repository: string, at: number, ending: boolean) {
		const counts = totals.get(repository);
		if (!counts || (!ending && hourOf(counts.since) === hourOf(at))) {
			return;
		}
		if (counts.successful || counts.failed) {
			print(report(repository, counts, started, at));
		}
		if (ending) {
			totals.delete(repository);
		} else {
			totals.set(repository, empty(hourOf(at)));
		}
	}
	const observe: ObservePoll = (repository, poll) => {
		const at = now();
		closeHour(repository, at, false);
		const counts = totals.get(repository) ?? empty(at);
		totals.set(repository, counts);
		if (poll) {
			counts.successful += 1;
			counts.cost += poll.cost;
			counts.requests += poll.requests;
		} else {
			counts.failed += 1;
		}
	};
	return {
		observe,
		reportThroughTick(watched?: ReadonlyMap<string, unknown>) {
			const at = now();
			for (const repository of totals.keys()) {
				closeHour(repository, at, !watched?.has(repository));
			}
		},
	};
}
