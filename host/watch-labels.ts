import { createLabel, missingLabels } from "../github/gh.ts";
import { labelsOfAMachine } from "../github/names.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { messageOf } from "./error-facts.ts";
import type { Exec } from "./exec.ts";

type Print = (line: string) => void;
type HostWithGh = { readonly gh: Exec; readonly repository: string };
type HostsOfThisTick = ReadonlyMap<string, HostWithGh | string>;

const afterAFailure = (repository: string, reasons: readonly string[]) =>
	[
		"The watch does not check the labels again before its restart.",
		`${COMMAND_NAME} repo add ${repository} creates each missing label.`,
		`The reason: ${reasons.join("; ")}`,
	].join(" ");

function missingOrWhyNotRead({ gh, repository }: HostWithGh, needed: readonly string[]): readonly string[] | string {
	try {
		return missingLabels(gh, repository, needed);
	} catch (error) {
		return messageOf(error);
	}
}

function whyNotCreated({ gh, repository }: HostWithGh, label: string): string | undefined {
	try {
		createLabel(gh, repository, label);
		return undefined;
	} catch (error) {
		return messageOf(error);
	}
}

function lineOfTheLabels(host: HostWithGh, needed: readonly string[]): string | undefined {
	const { repository } = host;
	const missing = missingOrWhyNotRead(host, needed);
	if (typeof missing === "string") {
		const notRead = `the labels of this machine were not read: ${needed.join(", ")}.`;
		return `${repository}: ${notRead} ${afterAFailure(repository, [missing])}`;
	}
	const created: string[] = [];
	const notCreated: string[] = [];
	const reasons: string[] = [];
	for (const label of missing) {
		const why = whyNotCreated(host, label);
		if (why === undefined) {
			created.push(label);
			continue;
		}
		notCreated.push(label);
		reasons.push(why);
	}
	const sentences = [
		...(created.length > 0 ? [`created the labels of this machine that were missing: ${created.join(", ")}.`] : []),
		...(notCreated.length > 0
			? [`labels of this machine are missing: ${notCreated.join(", ")}. ${afterAFailure(repository, reasons)}`]
			: []),
	];
	return sentences.length > 0 ? `${repository}: ${sentences.join(" ")}` : undefined;
}

export function labelsOfEachRepositoryOnce(
	places: readonly string[],
	print: Print,
): (repositories: readonly string[], hosts: HostsOfThisTick) => void {
	const needed = labelsOfAMachine(places);
	const checked = new Set<string>();
	return (repositories, hosts) => {
		for (const repository of repositories) {
			const host = hosts.get(repository);
			if (checked.has(repository) || typeof host !== "object") {
				continue;
			}
			checked.add(repository);
			const line = lineOfTheLabels(host, needed);
			if (line !== undefined) {
				print(line);
			}
		}
	};
}
