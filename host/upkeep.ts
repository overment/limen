import { fieldsOf, listOf, parseJson, textIn } from "../github/api-json.ts";
import { readRepositoryRule } from "../github/repository-rule.ts";
import { messageOf } from "./error-facts.ts";
import { drainsIn } from "./machine.ts";
import type { Host } from "./tick-state.ts";
import { openOneUpkeepIssue } from "./upkeep-issue.ts";
import type { StartPass } from "./upkeep-process.ts";
import type { UpkeepDraft } from "./upkeep-topics.ts";
import type { HostsOfThisTick } from "./watch-hosts.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const FIRST_LOOK_AFTER_MS = 15 * MINUTE_MS;
export const RULE_IS_READ_EACH_MS = 15 * MINUTE_MS;
export const PASS_EACH_MS = 6 * HOUR_MS;
export const PASS_AFTER_A_FAILURE_MS = 30 * MINUTE_MS;
const REPORTS_OF_THE_LAST_MS = 30 * 24 * HOUR_MS;
const WHAT = "the answer of the pass";

type Finished = { readonly text: string } | { readonly problem: string };
type OfARepository = { nextAt: number; running?: Promise<void>; finished?: Finished | undefined; said?: string };
type Parts = {
	readonly print: (line: string) => void;
	readonly wake: () => void;
	readonly startPass: StartPass;
	readonly places: readonly string[];
	readonly startedAt: number;
};

function draftsIn(text: string): UpkeepDraft[] {
	return listOf(parseJson(text, WHAT), WHAT).map((value) => {
		const fields = fieldsOf(value, WHAT);
		const named = (name: string) => textIn(fields, name, WHAT);
		const runs = listOf(fields.runs, WHAT).map(String);
		return { topic: named("topic"), title: named("title"), body: named("body"), readAt: named("readAt"), runs };
	});
}

function placeOrWhyNone(host: Host, places: readonly string[]): { readonly place: string } | { readonly why?: string } {
	const { maintainer: place } = readRepositoryRule(host.gh, host.repository);
	if (place === undefined || !places.includes(place)) {
		return {};
	}
	return host.taskOwnerId || host.targetBranch
		? { why: "upkeep: the setting has no effect with taskOwnerIds or targetBranches" }
		: { place };
}

export function upkeepOf({ print, wake, startPass, places, startedAt }: Parts) {
	const memory = new Map<string, OfARepository>();
	const stop = new AbortController();

	function start(host: Host, of: OfARepository) {
		const { repository, markAuthor, cloneUrl, localCopy, readerEnvironment } = host;
		if (!localCopy || !readerEnvironment) {
			return;
		}
		const since = new Date(host.now() - REPORTS_OF_THE_LAST_MS).toISOString();
		const folder = `${localCopy.folder}.upkeep`;
		const request = { repository, markAuthor, folder, localCopy: localCopy.folder, cloneUrl, since };
		of.running = startPass({ ...request, environment: readerEnvironment() }, stop.signal)
			.then(
				(text) => {
					of.finished = { text };
				},
				(error) => {
					of.finished = { problem: messageOf(error) };
				},
			)
			.then(wake);
	}

	function finish(host: Host, of: OfARepository, finished: Finished): string {
		of.finished = undefined;
		delete of.running;
		of.nextAt = host.now() + PASS_AFTER_A_FAILURE_MS;
		if ("problem" in finished) {
			return `upkeep: the pass failed: ${finished.problem}`;
		}
		const setting = placeOrWhyNone(host, places);
		const line =
			"place" in setting
				? openOneUpkeepIssue(host, draftsIn(finished.text), setting.place)
				: "upkeep: opened no issue, because the rule file no longer asks this machine for a maintainer";
		of.nextAt = host.now() + PASS_EACH_MS;
		return line;
	}

	function look(host: Host, of: OfARepository, hasSpace: () => boolean): string | undefined {
		if (of.finished) {
			return finish(host, of, of.finished);
		}
		if (of.running || host.now() < of.nextAt || !hasSpace()) {
			return undefined;
		}
		of.nextAt = host.now() + RULE_IS_READ_EACH_MS;
		const setting = placeOrWhyNone(host, places);
		if (!("place" in setting)) {
			return setting.why;
		}
		start(host, of);
		return undefined;
	}

	return {
		afterTheTick(repositories: readonly string[], hosts: HostsOfThisTick, hasSpace: () => boolean): void {
			for (const repository of repositories) {
				const host = hosts.get(repository);
				if (typeof host !== "object" || drainsIn(host.runsRoot)) {
					continue;
				}
				const of = memory.get(repository) ?? { nextAt: startedAt + FIRST_LOOK_AFTER_MS };
				memory.set(repository, of);
				let line: string | undefined;
				try {
					line = look(host, of, hasSpace);
				} catch (error) {
					line = `upkeep: ${messageOf(error)}`;
				}
				if (line !== undefined && line !== of.said) {
					print(`${repository}: ${line}`);
				}
				of.said = line ?? of.said ?? "";
			}
		},
		stop: () => stop.abort(),
	};
}
