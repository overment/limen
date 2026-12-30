import { generateArtifacts } from "./artifact-generation.ts";
import type { ArtifactBase } from "./base-artifacts.ts";
import { drainsIn } from "./machine.ts";
import type { HostsOfThisTick } from "./watch-hosts.ts";

const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;
type Last = { readonly at: number; readonly retryAt: Map<string, number> };

function pendingRetries(previous: Last | undefined, now: number) {
	const retryAt = previous?.retryAt ?? new Map<string, number>();
	for (const [commit, deadline] of retryAt) {
		if (deadline <= now) {
			retryAt.delete(commit);
		}
	}
	return retryAt;
}

export function artifactRefresh(print: (line: string) => void, stop: AbortSignal, generate = generateArtifacts) {
	const last = new Map<string, Last>();
	let running: Promise<void> | undefined;
	function afterTick(bases: ReadonlyMap<string, ArtifactBase>, hosts: HostsOfThisTick, hasSpace: () => boolean) {
		if (running || !bases.size || stop.aborted) {
			return;
		}
		const previous = (repository: string) => last.get(repository)?.at ?? -1;
		for (const [repository, base] of [...bases].sort(([a], [b]) => previous(a) - previous(b))) {
			const host = hosts.get(repository);
			if (typeof host !== "object" || !host.baseArtifacts) {
				continue;
			}
			const now = host.now();
			const retryAt = pendingRetries(last.get(repository), now);
			if (retryAt.has(base.commit)) {
				continue;
			}
			if (drainsIn(host.runsRoot) || host.outage.pausedAt(now) || !hasSpace()) {
				return;
			}
			const line = `${repository}: base artifacts for ${base.commit}`;
			last.set(repository, { at: now, retryAt });
			running = generate(host, base, stop)
				.then((result) => {
					if (result === "retirement-deferred") {
						print(`${line} ready; retirement deferred for unsafe or inaccessible entries.`);
					}
					if (result === "generated") {
						print(`${line} ready.`);
					}
				})
				.catch(() => {
					retryAt.set(base.commit, host.now() + RETRY_AFTER_FAILURE_MS);
					if (!stop.aborted) {
						print(`${line} unavailable. Check the command, timeout and private cache. Runs continue.`);
					}
				})
				.finally(() => {
					running = undefined;
				});
			return;
		}
	}
	return { afterTick, settled: () => running };
}
