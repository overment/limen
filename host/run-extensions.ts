import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { realPathOf } from "../extension/path-guard.ts";
import type { Role } from "../extension/roles.ts";
import { sameName } from "../github/names.ts";
import { readMachineConfig } from "./config.ts";
import { listAt, objectAt } from "./config-fields.ts";
import type { ExtensionGrant } from "./engine-config.ts";
import { messageOf } from "./error-facts.ts";
import { privateFileFingerprint, privateInventory } from "./private-inventory.ts";
import type { MachineOfTheSandbox } from "./sandbox-choice.ts";
import type { Settings } from "./settings.ts";

const comparable = (path: string) => path.normalize().toLowerCase();
const within = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);

function overlaps(path: string, folder: string) {
	const root = comparable(realPathOf(folder));
	const packagePath = comparable(path);
	return root === sep || within(packagePath, root) || within(root, packagePath);
}

function checkEntryPoints(files: ReturnType<typeof privateInventory>["files"]) {
	const manifest = files.find((file) => file.path.toLowerCase() === "package.json");
	if (!manifest) {
		return;
	}
	const fields = objectAt(JSON.parse(manifest.bytes.toString("utf8")), "package.json");
	const pi = objectAt(fields.pi ?? {}, "pi");
	if (!("extensions" in pi)) {
		return;
	}
	for (const entry of listAt(pi.extensions, "pi.extensions", /^/)) {
		const name = entry.replace(/^\.\//, "").replace(/\/$/, "");
		if (name !== "." && !files.some((file) => within(file.path, name))) {
			throw Error("pi.extensions must name files or directories in the pinned package");
		}
	}
}

export function extensionFingerprint(path: string, expected?: string) {
	const inventory = lstatSync(path).isDirectory() ? privateInventory(path) : undefined;
	const fingerprint = inventory?.fingerprint ?? privateFileFingerprint(path);
	if (expected !== undefined && fingerprint !== expected) {
		throw Error("sha256 mismatch");
	}
	if (inventory) {
		checkEntryPoints(inventory.files);
	}
	return fingerprint;
}

function checkPackage({ path, sha256 }: ExtensionGrant, writable: readonly string[], runsRoot: string) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) {
		throw Error("missing path");
	}
	if (realpathSync.native(path) !== path) {
		throw Error("expected a canonical path without links");
	}
	if (writable.some((folder) => overlaps(path, folder))) {
		throw Error("path overlaps writableFolders");
	}
	if (overlaps(path, runsRoot)) {
		throw Error("path overlaps the runs folder and its checkouts");
	}
	let folder = info.isDirectory() ? path : dirname(path);
	while (folder !== dirname(folder)) {
		if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false })) {
			throw Error("path inside a Git checkout");
		}
		folder = dirname(folder);
	}
	extensionFingerprint(path, sha256);
}

export function extensionsForRun(
	settings: Settings,
	machine: MachineOfTheSandbox & { readonly print: (line: string) => void },
	repository: string,
	runsRoot: string,
) {
	return (role: Role, requested: readonly string[]): readonly string[] => {
		const grants = settings.extensionGrants?.filter(
			(grant) =>
				requested.includes(grant.name) &&
				grant.roles.includes(role) &&
				grant.repositories.some((repo) => sameName(repo, repository)),
		);
		if (!grants?.length || !settings.configFile) {
			return [];
		}
		const current = readMachineConfig({ path: settings.configFile }, machine);
		const paths = new Set<string>();
		for (const grant of grants) {
			try {
				if (typeof current === "string" || !current.extensionGrants?.some((entry) => isDeepStrictEqual(entry, grant))) {
					throw Error("machine grant changed or unavailable");
				}
				checkPackage(grant, [...settings.sandbox.writable, ...(current.writableFolders ?? [])], runsRoot);
				paths.add(grant.path);
			} catch (error) {
				machine.print(`${repository} ${role}: skipped extension ${grant.name}: ${messageOf(error)}.`);
			}
		}
		return [...paths];
	};
}
