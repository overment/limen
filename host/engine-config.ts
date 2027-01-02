import { type Role, roleNamed } from "../extension/roles.ts";
import {
	ABSOLUTE_PATH_WITH_ANY_SIGN,
	absolutePathAt,
	EXTENSION_NAME,
	type Fields,
	listAt,
	NAME_IN_A_LABEL,
	objectAt,
	partOf,
	textAt,
	wrong,
} from "./config-fields.ts";

export type ExtensionGrant = {
	readonly name: string;
	readonly path: string;
	readonly sha256: string;
	readonly repositories: readonly string[];
	readonly roles: readonly Role[];
};

export function extensionGrantsOf(value: unknown, repositories: readonly string[]): ExtensionGrant[] {
	if (!Array.isArray(value)) {
		throw wrong("extensionGrants", "must be a list");
	}
	const names = new Set<string>();
	return value.map((item, index): ExtensionGrant => {
		const field = `extensionGrants[${index}]`;
		const grant = objectAt(item, field, ["name", "path", "sha256", "repositories", "roles"]);
		const name = textAt(grant.name, `${field}.name`, EXTENSION_NAME);
		if (names.has(name.toLowerCase())) {
			throw wrong(`${field}.name`, `repeats ${name}`);
		}
		names.add(name.toLowerCase());
		const selected = listAt(grant.repositories, `${field}.repositories`, /^/);
		if (selected.some((repo) => !repositories.includes(repo))) {
			throw wrong(`${field}.repositories`, 'must name full repositories exactly as listed in "repositories"');
		}
		return {
			name,
			path: absolutePathAt(grant.path, `${field}.path`),
			sha256: textAt(grant.sha256, `${field}.sha256`, /^[a-f0-9]{64}$/),
			repositories: selected,
			roles:
				"roles" in grant
					? listAt(grant.roles, `${field}.roles`, NAME_IN_A_LABEL).map(roleNamed)
					: ["builder", "reviewer"],
		};
	});
}

export type EngineDefaults = {
	readonly provider?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly bridge?: string;
	readonly bridgeProviders?: readonly string[];
	readonly extensions?: readonly string[];
};
type NamedModel = { readonly provider: string; readonly model: string; readonly thinking: string };
export type EngineProfiles = Readonly<Record<string, EngineDefaults & NamedModel>>;
export type EngineConfig = {
	readonly engine: EngineDefaults;
	readonly engines?: EngineProfiles;
	readonly extensionGrants?: readonly ExtensionGrant[];
};

const MODEL_FIELDS = ["provider", "model", "thinking"] as const;
const BRIDGE_FIELD = "bridge";
const BRIDGE_PROVIDERS_FIELD = "bridgeProviders";
const EXTENSIONS_FIELD = "extensions";
const ENGINE_FIELDS = [...MODEL_FIELDS, BRIDGE_FIELD, BRIDGE_PROVIDERS_FIELD, EXTENSIONS_FIELD] as const;
const DEFAULT_ENGINE_FIELD = "engine";
const PROFILES_FIELD = "engines";
const ONE_WORD = /^\S+$/;

function packagesOf(engine: Fields, field: string): Pick<EngineDefaults, "bridge" | "bridgeProviders" | "extensions"> {
	const listOf = (name: string, form: RegExp) => listAt(engine[name], `${field}.${name}`, form);
	return {
		...(BRIDGE_FIELD in engine ? { bridge: absolutePathAt(engine[BRIDGE_FIELD], `${field}.${BRIDGE_FIELD}`) } : {}),
		...(BRIDGE_PROVIDERS_FIELD in engine ? { bridgeProviders: listOf(BRIDGE_PROVIDERS_FIELD, ONE_WORD) } : {}),
		...(EXTENSIONS_FIELD in engine ? { extensions: listOf(EXTENSIONS_FIELD, ABSOLUTE_PATH_WITH_ANY_SIGN) } : {}),
	};
}

export function engineAt(value: unknown): EngineDefaults {
	const engine = objectAt(value, DEFAULT_ENGINE_FIELD, ENGINE_FIELDS);
	return {
		...partOf(engine, MODEL_FIELDS, (word, name) => textAt(word, `${DEFAULT_ENGINE_FIELD}.${name}`, ONE_WORD)),
		...packagesOf(engine, DEFAULT_ENGINE_FIELD),
	};
}

function profileAt(value: unknown, field: string): EngineProfiles[string] {
	const engine = objectAt(value, field, ENGINE_FIELDS);
	const word = (name: (typeof MODEL_FIELDS)[number]) => textAt(engine[name], `${field}.${name}`, ONE_WORD);
	return {
		provider: word("provider"),
		model: word("model"),
		thinking: word("thinking"),
		...packagesOf(engine, field),
	};
}

export function enginesAt(value: unknown): EngineProfiles {
	const profiles = Object.entries(objectAt(value, PROFILES_FIELD));
	const seen = new Set<string>();
	for (const [name] of profiles) {
		if (!NAME_IN_A_LABEL.test(name)) {
			throw wrong(PROFILES_FIELD, `names ${JSON.stringify(name)}, and a name has the form ${NAME_IN_A_LABEL.source}`);
		}
		if (seen.has(name.toLowerCase())) {
			throw wrong(PROFILES_FIELD, `names ${name} two times, and the case of a letter does not count`);
		}
		seen.add(name.toLowerCase());
	}
	return Object.fromEntries(profiles.map(([name, engine]) => [name, profileAt(engine, `${PROFILES_FIELD}.${name}`)]));
}

export const extensionListsOf = (engine: EngineDefaults, profiles: EngineProfiles = {}) =>
	[
		{ field: `${DEFAULT_ENGINE_FIELD}.${EXTENSIONS_FIELD}`, paths: engine.extensions ?? [] },
		...Object.entries(profiles).map(([name, { extensions = [] }]) => ({
			field: `${PROFILES_FIELD}.${name}.${EXTENSIONS_FIELD}`,
			paths: extensions,
		})),
	] as const;
