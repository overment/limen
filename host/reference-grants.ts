import { lstatSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { realPathOf } from "../extension/path-guard.ts";
import { type Reference, referenceList } from "../extension/references.ts";
import { checkedSharedFolder, refusedRunsOverlap, refuseReferenceOverlap } from "../extension/sandbox-plan.ts";
import { NO_SANDBOX } from "../extension/sandbox-settings.ts";
import type { SandboxChoice } from "./sandbox-choice.ts";

export type Grants = Readonly<Record<string, readonly Reference[]>>;

export function grantsOf(value: unknown, repositories: readonly string[], field = "references"): Grants {
	if (typeof value !== "object" || !value || Array.isArray(value) || !Object.keys(value).length) {
		throw new Error(`the field "${field}" must map listed repositories to their ${field}`);
	}
	const grants: Record<string, readonly Reference[]> = {};
	for (const [name, list] of Object.entries(value)) {
		const key = name.toLowerCase();
		if (!repositories.includes(name) || name.split("/").some((part) => part === "." || part === "..")) {
			throw new Error(`${field} must name a full repository exactly as listed in repositories: ${name}`);
		}
		grants[key] = referenceList(list, field);
	}
	return grants;
}

function unlinkedConfigPath(file: string): string {
	if (file.split(sep).includes("..")) {
		throw new Error('references needs a configuration path with no links or ".."');
	}
	const config = realPathOf(file);
	const info = lstatSync(file, { throwIfNoEntry: false });
	if (config !== resolve(file) || (info && (!info.isFile() || info.nlink !== 1))) {
		throw new Error("references needs a configuration file with no links");
	}
	return config;
}

export function checkReferenceBoundary(sandbox: SandboxChoice, file: string): void {
	if (sandbox.name === NO_SANDBOX) {
		throw new Error("references needs a sandbox");
	}
	if (!sandbox.shared) {
		throw new Error("references needs an absolute runs folder");
	}
	const refused = refusedRunsOverlap(sandbox.shared, sandbox.writable);
	if (refused) {
		throw new Error(`${refused.problem} ${refused.fix}`);
	}
	const writable = [...sandbox.writable, dirname(checkedSharedFolder(sandbox.shared))];
	refuseReferenceOverlap(sandbox.hidden, [...sandbox.readOnly, ...sandbox.localSockets, ...writable]);
	const config = unlinkedConfigPath(file);
	const comparable = (path: string) => path.normalize().toLowerCase();
	if (writable.some((folder) => comparable(config).startsWith(`${comparable(realPathOf(folder))}/`))) {
		throw new Error("references needs a configuration outside the folders that commands can write");
	}
}
