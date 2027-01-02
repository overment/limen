import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fieldsOf, parseJson } from "../github/api-json.ts";
import type { EngineChoice } from "./engine.ts";

type OwnToolsToTurnOff = { readonly state: "on" | "unknown"; readonly why: string; readonly fix: string };
export type OwnTools = { readonly state: "off"; readonly why: string } | OwnToolsToTurnOff;
export type EngineToJudge = Pick<EngineChoice, "provider" | "bridge" | "extensions" | "environment">;

type Package = { readonly name: string; readonly version: string };
type Environment = EngineChoice["environment"];
type ProviderPackage = {
	readonly name: string;
	readonly providers: readonly string[];
	readonly inServiceBeforeTheRefusal?: true;
	readonly ownTools: (version: string, environment: Environment) => OwnTools;
};

export const AGENT_FOLDER_VARIABLE = "PI_CODING_AGENT_DIR";
const PACKAGE_OF_ANTIGRAVITY = "pi-antigravity-acp-provider";
export const PROVIDERS_OF_ANTIGRAVITY: readonly string[] = ["antigravity-acp", "antigravity-acp-cli"];
const PACKAGE_OF_THE_CLAUDE_BRIDGE = "@vanillagreen/pi-claude-bridge";
const FIRST_ANTIGRAVITY_VERSION_THAT_TURNS_ITS_TOOLS_OFF = "0.1.24";
const VARIABLES_THAT_CHOOSE_ANOTHER_ANTIGRAVITY_PROGRAM = ["AGY_ACP_CLI", "AGY_ACP_BIN"] as const;
const CONNECTORS_VARIABLE = "CLAUDE_BRIDGE_ENABLE_CONNECTORS";
const CONNECTORS_SETTING = "enableConnectors";
const WORDS_THAT_TURN_CONNECTORS_ON = ["1", "true", "yes", "on"];
const VERSION = /^(\d+)\.(\d+)\.(\d+)/;
const USE_A_PROVIDER_WHOSE_TOOLS_ARE_OFF = `Use ${PACKAGE_OF_ANTIGRAVITY} for Gemini: a run turns its own tools off.`;

export function agentFolderOf(environment: Environment): string {
	const home = environment.HOME || homedir();
	const named = environment[AGENT_FOLDER_VARIABLE]?.trim();
	if (!named) {
		return join(home, ".pi", "agent");
	}
	return named === "~" || named.startsWith("~/") ? join(home, named.slice(1)) : named;
}

export function fieldsInTheFile(path: string): Record<string, unknown> {
	try {
		return { ...fieldsOf(parseJson(readFileSync(path, "utf8"), path), path) };
	} catch {
		return {};
	}
}

function packageAt(path: string): Package | undefined {
	const manifest = join(path, "package.json");
	if (existsSync(manifest)) {
		const { name, version } = fieldsInTheFile(manifest);
		return typeof name === "string" && typeof version === "string" ? { name, version } : undefined;
	}
	return dirname(path) === path ? undefined : packageAt(dirname(path));
}

function isBefore(version: string, first: string): boolean | undefined {
	const [parts, limits] = [version, first].map((text) => VERSION.exec(text)?.slice(1).map(Number));
	if (!parts || !limits) {
		return undefined;
	}
	const different = parts.findIndex((part, index) => part !== limits[index]);
	return different >= 0 && (parts[different] ?? 0) < (limits[different] ?? 0);
}

function ownToolsOfAntigravity(version: string, environment: Environment): OwnTools {
	const chosen = VARIABLES_THAT_CHOOSE_ANOTHER_ANTIGRAVITY_PROGRAM.find((name) => environment[name]?.trim());
	const old = isBefore(version, FIRST_ANTIGRAVITY_VERSION_THAT_TURNS_ITS_TOOLS_OFF);
	const needed = `${PACKAGE_OF_ANTIGRAVITY} ${FIRST_ANTIGRAVITY_VERSION_THAT_TURNS_ITS_TOOLS_OFF} or later`;
	const fix = `Install ${needed}, and restart the watch.`;
	if (old === undefined) {
		return { state: "unknown", why: `the version ${version} of ${PACKAGE_OF_ANTIGRAVITY} has another form`, fix };
	}
	if (old) {
		return { state: "on", why: `${PACKAGE_OF_ANTIGRAVITY} ${version} has no setting that turns them off`, fix };
	}
	if (chosen) {
		return {
			state: "unknown",
			why: `${chosen} chooses another Antigravity program, and no check shows that it obeys the settings of the run`,
			fix: `Remove ${chosen} from the environment of the watch, so that the provider uses the program that it verifies.`,
		};
	}
	return { state: "off", why: `the settings of the run give ${PACKAGE_OF_ANTIGRAVITY} an empty list of them` };
}

function connectorsAreOnIn(fields: Record<string, unknown>, ...path: readonly string[]): boolean {
	const [name, ...rest] = path;
	if (name === undefined) {
		return fields[CONNECTORS_SETTING] === true;
	}
	const inner = fields[name];
	return typeof inner === "object" && inner !== null && connectorsAreOnIn({ ...inner }, ...rest);
}

function placeThatTurnsConnectorsOn(environment: Environment): string | undefined {
	if (WORDS_THAT_TURN_CONNECTORS_ON.includes((environment[CONNECTORS_VARIABLE] ?? "").trim().toLowerCase())) {
		return CONNECTORS_VARIABLE;
	}
	const agent = agentFolderOf(environment);
	const [own, shared] = [join(agent, "claude-bridge.json"), join(agent, "settings.json")];
	const ofTheBridge = fieldsInTheFile(own);
	if (connectorsAreOnIn(ofTheBridge) || connectorsAreOnIn(ofTheBridge, "provider")) {
		return own;
	}
	const inTheManager = ["kendex", "extensionManager", "config", PACKAGE_OF_THE_CLAUDE_BRIDGE];
	return connectorsAreOnIn(fieldsInTheFile(shared), ...inTheManager) ? shared : undefined;
}

function ownToolsOfTheClaudeBridge(_version: string, environment: Environment): OwnTools {
	const place = placeThatTurnsConnectorsOn(environment);
	return place === undefined
		? { state: "off", why: "the bridge removes the tools of Claude Code when it gets the tools of a run" }
		: {
				state: "on",
				why: `${place} gives the model the connectors of the Claude account`,
				fix: `Turn ${CONNECTORS_SETTING} off in ${place}, and restart the watch.`,
			};
}

const alwaysOn = (why: string) => (): OwnTools => ({ state: "on", why, fix: USE_A_PROVIDER_WHOSE_TOOLS_ARE_OFF });

const PROVIDER_PACKAGES: readonly ProviderPackage[] = [
	{
		name: PACKAGE_OF_THE_CLAUDE_BRIDGE,
		providers: ["pi-claude"],
		inServiceBeforeTheRefusal: true,
		ownTools: ownToolsOfTheClaudeBridge,
	},
	{
		name: PACKAGE_OF_ANTIGRAVITY,
		providers: PROVIDERS_OF_ANTIGRAVITY,
		inServiceBeforeTheRefusal: true,
		ownTools: ownToolsOfAntigravity,
	},
	{
		name: "pi-antigravity",
		providers: ["antigravity"],
		ownTools: alwaysOn("pi-antigravity lets Antigravity use its own tools and has no setting that removes them"),
	},
	{
		name: "@estebanforge/pi-antigravity-bridge",
		providers: ["antigravity"],
		ownTools: alwaysOn("@estebanforge/pi-antigravity-bridge lets Antigravity run its own commands and edits"),
	},
];

const pathsOfThePackages = ({ provider, bridge, extensions = [] }: EngineToJudge): readonly string[] => [
	...(bridge.providers.includes(provider) && bridge.path !== undefined ? [bridge.path] : []),
	...extensions,
];

function providerPackagesOf(engine: EngineToJudge) {
	const ofThisProvider = PROVIDER_PACKAGES.filter(({ providers }) => providers.includes(engine.provider));
	return pathsOfThePackages(engine).flatMap((path) => {
		const found = packageAt(path);
		const known = ofThisProvider.find(({ name }) => name === found?.name);
		return found && known
			? [{ known, version: found.version, tools: known.ownTools(found.version, engine.environment) }]
			: [];
	});
}

export const usesAntigravity = (engine: EngineToJudge): boolean =>
	providerPackagesOf(engine).some(({ known }) => known.name === PACKAGE_OF_ANTIGRAVITY);

export function ownToolsOf(engine: EngineToJudge): OwnTools {
	if (pathsOfThePackages(engine).length === 0) {
		return { state: "off", why: "the provider is part of Pi, which has no tools but those of the run" };
	}
	const judged = providerPackagesOf(engine).map(({ tools }) => tools);
	const worst = (["on", "unknown", "off"] as const).flatMap((state) => judged.filter((tools) => tools.state === state));
	return (
		worst[0] ?? {
			state: "unknown",
			why: "Limen does not know the package of this provider",
			fix: 'Show what "A new provider" in docs/reference.md asks for before issues use it.',
		}
	);
}

export function requireLandingProvider(engine: EngineToJudge) {
	const tools = ownToolsOf(engine);
	if (tools.state !== "off") {
		throw Error(`Landing needs a provider without tools: ${tools.why}`);
	}
	for (const { known, version } of providerPackagesOf(engine)) {
		if (
			known.name === PACKAGE_OF_THE_CLAUDE_BRIDGE &&
			(!/^\d+\.\d+\.\d+$/.test(version) || isBefore(version, "5.5.0"))
		) {
			throw Error("Landing needs Claude bridge 5.5.0 or later to keep native tools off on a turn without tools");
		}
	}
}

export function refusedOwnToolsOf(engine: EngineToJudge): OwnToolsToTurnOff | undefined {
	return providerPackagesOf(engine)
		.filter(({ known }) => !known.inServiceBeforeTheRefusal)
		.flatMap(({ tools }) => (tools.state === "on" ? [tools] : []))[0];
}

export function refuseANewEngineWithItsOwnTools(engine: EngineToJudge): void {
	const refused = refusedOwnToolsOf(engine);
	if (refused) {
		const what = `The provider ${engine.provider} has its own tools on, outside the sandbox`;
		throw new Error(`${what}, so no run starts with it: ${refused.why}. ${refused.fix}`);
	}
}
