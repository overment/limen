import { existsSync } from "node:fs";
import type { AppRole } from "../apps/manifest.ts";
import { missingLabels } from "../github/gh.ts";
import { labelsOfAMachine } from "../github/names.ts";
import { RULE_FILE, type RuleRead, ruleOfContents } from "../github/repository-rule.ts";
import { configPathOf, type MachineConfig, readMachineConfig } from "../host/config.ts";
import type { Exec } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { type Settings, settingsOf } from "../host/settings.ts";
import type { DoctorFacts } from "./doctor-facts.ts";
import {
	type AppAccess,
	appAccessOf,
	ghIdentityOf,
	type LoginRead,
	type ReadIdentity,
	readLogin,
	withToken,
} from "./read-identity.ts";
import {
	type EntryRead,
	entryOfContents,
	type FileRead,
	fileOfContents,
	type RepositoryRead,
	readContents,
	readRepository,
	readTopLevel,
	type TopLevelEntry,
} from "./repository-read.ts";

function once<T>(make: () => T): () => T {
	let made: { readonly value: T } | undefined;
	return () => {
		made ??= { value: make() };
		return made.value;
	};
}

function oncePerKey<K extends string, T>(make: (key: K) => T): (key: K) => T {
	const made = new Map<string, T>();
	return (key) => {
		const known = key.toLowerCase();
		const value = made.get(known) ?? make(key);
		made.set(known, value);
		return value;
	};
}

export const HOW_TO_WRITE_THE_CONFIGURATION = 'README.md, section "Install", shows each field';

type ConfigRead =
	| { readonly kind: "read"; readonly path: string; readonly config: MachineConfig }
	| { readonly kind: "missing" | "wrong"; readonly path: string; readonly reason: string };

export function readConfig(facts: DoctorFacts): ConfigRead {
	const where = configPathOf(undefined, limenPlacesOf(facts));
	if (!existsSync(where.path)) {
		return { kind: "missing", path: where.path, reason: `The configuration file ${where.path} does not exist.` };
	}
	const config = readMachineConfig(where, facts);
	if (typeof config === "string") {
		return { kind: "wrong", path: where.path, reason: config };
	}
	return { kind: "read", path: where.path, config };
}

export const configOrNone = (read: ConfigRead) => (read.kind === "read" ? read.config : undefined);

const settingsFrom = (facts: DoctorFacts, read: ConfigRead): Settings =>
	settingsOf(configOrNone(read), { machine: undefined, places: undefined }, facts);

export const repositoriesOf = (read: ConfigRead): readonly string[] =>
	read.kind === "read" ? read.config.repositories : [];

export type Reading = {
	readonly facts: DoctorFacts;
	readonly gh: Exec;
	readonly config: () => ConfigRead;
	readonly settings: () => Settings;
	readonly login: () => LoginRead;
	readonly identity: () => ReadIdentity;
	readonly app: (role: AppRole) => AppAccess;
	readonly labelsNeeded: () => readonly string[];
	readonly repository: (name: string) => RepositoryRead;
	readonly rule: (name: string) => RuleRead;
	readonly missingLabels: (name: string) => readonly string[];
	readonly topLevel: (name: string) => readonly TopLevelEntry[];
	readonly file: (name: string, path: string) => FileRead;
	readonly entry: (name: string, path: string) => EntryRead;
};

export const GH = "gh";

function contentsReadOnce(gh: Exec) {
	const made = new Map<string, unknown>();
	return (repository: string, path: string): unknown => {
		const key = `${repository.toLowerCase()}\n${path}`;
		const read = made.has(key) ? made.get(key) : readContents(gh, repository, path);
		made.set(key, read);
		return read;
	};
}

function repositoryReads(gh: Exec, labelsNeeded: () => readonly string[]) {
	const contents = contentsReadOnce(gh);
	return {
		gh,
		repository: oncePerKey((name) => readRepository(gh, name)),
		rule: oncePerKey((name) => ruleOfContents(contents(name, RULE_FILE))),
		missingLabels: oncePerKey((name) => missingLabels(gh, name, labelsNeeded())),
		topLevel: oncePerKey((name) => readTopLevel(gh, name)),
		file: (name: string, path: string) => fileOfContents(contents(name, path), `${path} of ${name}`),
		entry: (name: string, path: string) => entryOfContents(contents(name, path), path),
	};
}

export function readingOf(facts: DoctorFacts): Reading {
	const config = once(() => readConfig(facts));
	const settings = once(() => settingsFrom(facts, config()));
	const labelsNeeded = once(() => labelsOfAMachine(settings().machine.places));
	const gh = facts.program(GH);
	const login = once(() => readLogin(gh, facts.environment));
	return {
		facts,
		config,
		settings,
		login,
		identity: () => ghIdentityOf(login()),
		app: oncePerKey((role: AppRole) => appAccessOf(facts, role)),
		labelsNeeded,
		...repositoryReads(gh, labelsNeeded),
	};
}

export function readingAs(reading: Reading, identity: ReadIdentity): Reading {
	const gh = identity.kind === "builder-app" ? withToken(reading.facts.program(GH), identity.token) : reading.gh;
	return { ...reading, identity: () => identity, ...repositoryReads(gh, reading.labelsNeeded) };
}
