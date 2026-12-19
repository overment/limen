import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../apps/api.ts";
import type { CreateParts } from "../apps/create.ts";
import type { Terminal } from "../cli/terminal.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import type { MachineFacts } from "../machine/checks.ts";
import type { DoctorFacts } from "../machine/doctor-facts.ts";
import { configOrNone, readConfig } from "../machine/reading.ts";
import type { ApplyFacts } from "../machine/update-apply.ts";

type PackageFacts = { readonly version: string; readonly engines: string; readonly folder: string };

export type LimenParts = {
	readonly terminal: Terminal;
	readonly watch: WatchParts;
	readonly apps: CreateParts;
	readonly stopSignal: () => AbortSignal;
	readonly machine: MachineFacts;
	readonly package: PackageFacts;
	readonly tempFolder: string;
	readonly uid: number;
};

export function packageFacts(folder: string): PackageFacts {
	const manifest: unknown = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
	const engines = isRecord(manifest) && isRecord(manifest.engines) ? manifest.engines.node : undefined;
	const version = isRecord(manifest) ? manifest.version : undefined;
	if (typeof version !== "string" || typeof engines !== "string") {
		throw new Error(`${join(folder, "package.json")} names no version or no engines.node.`);
	}
	return { version, engines, folder };
}

export function machineFactsOf(parts: LimenParts): DoctorFacts {
	const { environment, store, api, hostName, platform, home } = parts.watch;
	const facts = { ...parts.machine, environment, store, api, hostName, platform, home };
	return { ...facts, runsFolder: configOrNone(readConfig(facts))?.runsFolder };
}

export const updateFactsOf = (parts: LimenParts): ApplyFacts => ({
	...machineFactsOf(parts),
	copy: parts.package.folder,
	version: parts.package.version,
	tempFolder: parts.tempFolder,
	uid: parts.uid,
	now: parts.watch.now,
	sleep: parts.watch.sleep,
});
