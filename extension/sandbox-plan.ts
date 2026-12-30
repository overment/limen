import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { grantFilesIn } from "./local-scout-grant.ts";
import { realPathOf } from "./path-guard.ts";
import { referenceFolderOf } from "./references.ts";
import type { CommandVariables, SandboxOfACommand, VariableThatTheCommandEnvironmentSets } from "./sandbox-settings.ts";
import { workFolderOf } from "./work-folder.ts";

type DeveloperTools = { readonly folder: string; readonly sdk?: string };
export type SandboxFolders = {
	readonly work: string;
	readonly code: string;
	readonly writable: readonly string[];
	readonly writableOfTheMachine: readonly string[];
	readonly shared: readonly string[];
	readonly readOnly: readonly string[];
	readonly hidden: readonly string[];
	readonly above: readonly string[];
	readonly record: string;
	readonly localSockets: readonly string[];
};
export type SandboxPlan = {
	readonly code: string;
	readonly fixedPrompt: string;
	readonly home: string;
	readonly temp: string;
	readonly path: string;
	readonly ownerHome: string;
	readonly developer?: DeveloperTools;
	readonly shared?: string;
	readonly folders: SandboxFolders;
	readonly machServices: readonly string[];
};
type SandboxInput = {
	readonly checkout: string;
	readonly record: string;
	readonly readOnly: readonly string[];
	readonly writable?: readonly string[];
	readonly hidden?: readonly string[];
	readonly machServices: readonly string[];
	readonly localSockets: readonly string[];
	readonly shared?: string | undefined;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly ownerHome: string;
};
type CommandPaths = Pick<SandboxInput, "environment" | "ownerHome" | "readOnly">;
type PathsThatThePlanResolves = Readonly<Record<string, readonly string[]>>;
type WritableFolderRulesInput = Pick<
	SandboxInput,
	"readOnly" | "writable" | "hidden" | "shared" | "localSockets" | "environment"
>;
type RefusedWritableFolder = { readonly problem: string; readonly fix: string };

const XCODE_SELECT_LINK = "/private/var/db/xcode_select_link";
const XCODE = "/Applications/Xcode.app/Contents/Developer";
const COMMAND_LINE_TOOLS = "/Library/Developer/CommandLineTools";
const SDK_IN_A_DEVELOPER_FOLDER = ["SDKs/MacOSX.sdk", "Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk"];
const FIELD_OF_THE_WRITABLE_FOLDERS = "writableFolders";
const WHY_NO_LINK_ON_THE_PATH =
	"A command of a run can put a link in the place of a folder that it writes, so a run opens a listed folder only by a path with no link.";
const MOST_LINKS_ON_ONE_PATH = 40;
export const SHARED_FOLDER_IN_THE_RUNS_FOLDER = ".shared";
const CACHE_OF_NPM = "npm-cache";
const BROWSERS_OF_PLAYWRIGHT = "playwright-browsers";
const LOGS_OF_NPM_IN_THE_HOME_OF_A_RUN = [".npm", "_logs"] as const;
const PLAYWRIGHT_KEEPS_THE_BROWSERS_OF_OTHER_RUNS = "1";
export const SHELL_IN_THE_SANDBOX = "/bin/bash";
export const INSIDE_THE_SANDBOX_VARIABLE = "LIMEN_INSIDE_THE_SANDBOX";
export const shellQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const isWithin = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);
const isThereAlsoAsALinkToNothing = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const partsOf = (path: string) => path.split(sep).filter((part) => part !== "" && part !== ".");
const realPathOrAsWritten = (path: string) => (existsSync(path) ? realpathSync(path) : path);
const realOfEach = (folders: readonly string[]) =>
	folders.filter((folder) => existsSync(folder)).map((folder) => realpathSync(folder));

export function developerToolsOf(environment: SandboxInput["environment"]): DeveloperTools | undefined {
	const candidates = [environment.DEVELOPER_DIR, COMMAND_LINE_TOOLS, XCODE_SELECT_LINK, XCODE];
	const folder = candidates.flatMap((path) => (path && existsSync(path) ? [realpathSync(path)] : []))[0];
	if (folder === undefined) {
		return undefined;
	}
	const sdk = SDK_IN_A_DEVELOPER_FOLDER.map((path) => join(folder, path)).find((path) => existsSync(path));
	return { folder, ...(sdk ? { sdk } : {}) };
}

function deepestPartThatIsThere(folder: string): string {
	let part = folder;
	while (!isThereAlsoAsALinkToNothing(part) && part !== dirname(part)) {
		part = dirname(part);
	}
	return part;
}

function linkOnThePathOf(folder: string): RefusedWritableFolder | undefined {
	const part = deepestPartThatIsThere(folder);
	const real = existsSync(part) ? realpathSync(part) : undefined;
	if (real === part) {
		return undefined;
	}
	const hasALink = `The writable folder ${folder} of this machine has a symbolic link on its path`;
	if (real === undefined) {
		return {
			problem: `${hasALink}: ${part} is a symbolic link that leads to no folder. ${WHY_NO_LINK_ON_THE_PATH}`,
			fix: `Remove the link ${part}, or name another folder in the field "${FIELD_OF_THE_WRITABLE_FOLDERS}".`,
		};
	}
	const realPath = join(real, relative(part, folder));
	return {
		problem: `${hasALink}: its real path is ${realPath}. ${WHY_NO_LINK_ON_THE_PATH}`,
		fix: `Remove the link, or write ${realPath} in the field "${FIELD_OF_THE_WRITABLE_FOLDERS}".`,
	};
}

function inOrAroundAHiddenFolder(folder: string, hidden: readonly string[]): RefusedWritableFolder | undefined {
	const fix = `Remove ${folder} from the field "${FIELD_OF_THE_WRITABLE_FOLDERS}".`;
	const holdsIt = hidden.find((each) => isWithin(folder, each));
	if (holdsIt !== undefined) {
		return {
			problem: `The writable folder ${folder} of this machine is inside ${holdsIt}, a folder of Limen that a command of a run cannot open.`,
			fix,
		};
	}
	const isInIt = hidden.find((each) => isWithin(each, folder));
	if (isInIt !== undefined) {
		return {
			problem: `The writable folder ${folder} of this machine holds ${isInIt}, a folder of Limen that a command of a run cannot open. A command that writes the outer folder could move a folder between them, and open the folder of Limen under the new name.`,
			fix,
		};
	}
	return undefined;
}

function targetOfALinkAt(path: string): string | undefined {
	try {
		return readlinkSync(path);
	} catch {
		return undefined;
	}
}

function eachPlaceOnTheWayTo(path: string): string[] {
	const places: string[] = [];
	const left = partsOf(isAbsolute(path) ? path : resolve(path));
	let at: string = sep;
	let links = 0;
	while (left.length > 0 && links <= MOST_LINKS_ON_ONE_PATH) {
		const part = left.shift() ?? "";
		const next = part === ".." ? dirname(at) : join(at, part);
		const target = part === ".." ? undefined : targetOfALinkAt(next);
		if (target === undefined) {
			at = next;
			places.push(at);
			continue;
		}
		links += 1;
		left.unshift(...partsOf(target));
		at = isAbsolute(target) ? sep : at;
	}
	return places;
}

function pathThroughAWritableFolder(
	named: PathsThatThePlanResolves,
	writable: readonly string[],
): RefusedWritableFolder | undefined {
	for (const [source, paths] of Object.entries(writable.length > 0 ? named : {})) {
		for (const path of paths) {
			const places = eachPlaceOnTheWayTo(path);
			const folder = writable.find((each) => places.some((place) => isWithin(place, each)));
			if (folder !== undefined) {
				return {
					problem: `The path ${path}, which ${source} names, leads through ${folder}, a writable folder of this machine. A command of a run writes that folder, so it can put a symbolic link on the path, and the next run would open what the link leads to.`,
					fix: `Name a path outside ${folder} in ${source}, or remove ${folder} from the field "${FIELD_OF_THE_WRITABLE_FOLDERS}".`,
				};
			}
		}
	}
	return undefined;
}

const asThePlanNamesThem = (listed: readonly string[]) => listed.map((written) => resolve(written));

const comparable = (path: string) => path.normalize().toLowerCase();
const overlap = (a: string, b: string) => a === sep || b === sep || isWithin(a, b) || isWithin(b, a);

export function refusedRunsOverlap(shared: string, writable: readonly string[]): RefusedWritableFolder | undefined {
	if (writable.length === 0) {
		return undefined;
	}
	const runs = comparable(realPathOf(dirname(shared)));
	const folder = writable.find((path) => overlap(comparable(realPathOf(path)), runs));
	if (folder !== undefined) {
		return {
			problem: `The field "${FIELD_OF_THE_WRITABLE_FOLDERS}" names ${folder}, which overlaps the runs folder.`,
			fix: `Remove ${folder} from the field "${FIELD_OF_THE_WRITABLE_FOLDERS}".`,
		};
	}
	return pathThroughAWritableFolder({ "the runs folder": [dirname(shared)] }, asThePlanNamesThem(writable));
}

export function refusedWritableFolderOf(input: WritableFolderRulesInput): RefusedWritableFolder | undefined {
	const folders = asThePlanNamesThem(input.writable ?? []);
	const hiddenAsWrittenAndReal = [...(input.hidden ?? []), ...realOfEach(input.hidden ?? [])];
	for (const folder of folders) {
		const refused = linkOnThePathOf(folder) ?? inOrAroundAHiddenFolder(folder, hiddenAsWrittenAndReal);
		if (refused !== undefined) {
			return refused;
		}
	}
	const resolved = {
		'the field "readOnlyFolders"': input.readOnly,
		'the field "localSockets"': input.localSockets,
		"the variable DEVELOPER_DIR": [input.environment.DEVELOPER_DIR ?? ""].filter(Boolean),
	};
	const runs = input.shared ? refusedRunsOverlap(input.shared, folders) : undefined;
	return runs ?? pathThroughAWritableFolder(resolved, folders);
}

function madeWritableFoldersOfTheMachine(input: WritableFolderRulesInput): string[] {
	const refused = refusedWritableFolderOf(input);
	if (refused !== undefined) {
		throw new Error(`${refused.problem} ${refused.fix}`);
	}
	const folders = asThePlanNamesThem(input.writable ?? []);
	for (const folder of folders) {
		mkdirSync(folder, { recursive: true });
	}
	return folders;
}

function foldersAboveOutsideTheHome(work: string, ownerHome: string): string[] {
	const above: string[] = [];
	for (let folder = dirname(work); folder !== dirname(folder); folder = dirname(folder)) {
		above.unshift(folder);
	}
	return isWithin(work, ownerHome) ? [] : above;
}

function madeFolder(path: string): string {
	mkdirSync(path, { recursive: true });
	return realpathSync(path);
}

export function checkedSharedFolder(path: string): string {
	const shared = join(realPathOf(dirname(path)), SHARED_FOLDER_IN_THE_RUNS_FOLDER);
	const linked = lstatSync(shared, { throwIfNoEntry: false })?.isSymbolicLink();
	if (basename(path) !== SHARED_FOLDER_IN_THE_RUNS_FOLDER || linked) {
		throw new Error("The shared folder must be .shared in the runs folder, not a symbolic link.");
	}
	return shared;
}

export function pathOfCommands(input: CommandPaths, developer: string | undefined): string {
	const readable = (folder: string) =>
		!isWithin(folder, input.ownerHome) || input.readOnly.some((root) => isWithin(folder, root));
	const ofTheHost = (input.environment.PATH ?? "").split(delimiter).filter(Boolean).filter(readable);
	const developerTools = developer ? [join(developer, "usr", "bin")] : [];
	return [...new Set([...developerTools, ...ofTheHost])].join(delimiter);
}

export function refuseReferenceOverlap(hidden: readonly string[], paths: readonly string[]): void {
	const source = referenceFolderOf(hidden);
	const real = realPathOf(source);
	if (source !== real) {
		throw new Error("The reference folder must have no symbolic link on its path.");
	}
	refuseOverlap(real, paths, "reference folder");
}

function refuseOverlap(source: string, paths: readonly string[], name: string): void {
	if (paths.some((path) => overlap(comparable(realPathOf(path)), comparable(source)))) {
		throw new Error(`The ${name} overlaps a path open to commands of a run.`);
	}
}

function refuseExposedGrants([config]: readonly string[], exposed: readonly string[]): void {
	for (const grant of config ? grantFilesIn(config) : []) {
		if (isThereAlsoAsALinkToNothing(grant)) {
			refuseOverlap(realPathOf(grant), exposed, `${basename(grant, ".json").replace("-", " ")} grant`);
		}
	}
}

export function sandboxPlanOf(input: SandboxInput): SandboxPlan {
	const code = realpathSync(input.checkout);
	const { work, fixedPrompt, home, temp } = workFolderOf(code);
	const tools = developerToolsOf(input.environment);
	const developer = tools?.folder;
	const readOnly = realOfEach(input.readOnly);
	const realHome = madeFolder(home);
	const realTemp = madeFolder(temp);
	const ownerHome = existsSync(input.ownerHome) ? realpathSync(input.ownerHome) : input.ownerHome;
	const shared = input.shared === undefined ? undefined : checkedSharedFolder(input.shared);
	const hidden = realOfEach(input.hidden ?? []);
	const open = [work, realHome, realTemp, ...readOnly, ...(input.writable ?? []), ...input.localSockets];
	if (developer) {
		open.push(developer);
	}
	if (shared) {
		open.push(shared);
	}
	if (input.hidden?.length && isThereAlsoAsALinkToNothing(referenceFolderOf(input.hidden))) {
		refuseReferenceOverlap(input.hidden, open);
	}
	refuseExposedGrants(input.hidden ?? [], shared ? [...open, dirname(shared)] : open);
	const writableOfTheMachine = madeWritableFoldersOfTheMachine(input);
	if (shared) {
		const runs = dirname(shared);
		if (!hidden.some((folder) => isWithin(runs, folder))) {
			hidden.push(runs);
		}
		mkdirSync(shared, { recursive: true });
	}
	return {
		code,
		fixedPrompt,
		home: realHome,
		temp: realTemp,
		path: pathOfCommands(input, developer),
		ownerHome,
		...(tools ? { developer: tools } : {}),
		...(shared === undefined ? {} : { shared }),
		folders: {
			work,
			code,
			writable: [code, realHome, realTemp],
			writableOfTheMachine,
			shared: shared === undefined ? [] : [shared],
			readOnly: [...readOnly, ...(developer ? [developer] : [])],
			hidden,
			above: foldersAboveOutsideTheHome(work, ownerHome),
			record: realpathSync(input.record),
			localSockets: input.localSockets.map(realPathOrAsWritten),
		},
		machServices: input.machServices,
	};
}

export function variablesOfTheSharedFolder(shared: string | undefined): CommandVariables {
	if (shared === undefined) {
		return {};
	}
	return {
		npm_config_cache: join(shared, CACHE_OF_NPM),
		PLAYWRIGHT_BROWSERS_PATH: join(shared, BROWSERS_OF_PLAYWRIGHT),
		PLAYWRIGHT_SKIP_BROWSER_GC: PLAYWRIGHT_KEEPS_THE_BROWSERS_OF_OTHER_RUNS,
	};
}

function variablesOfARunWithASharedFolder(shared: string | undefined, home: string): CommandVariables {
	if (shared === undefined) {
		return {};
	}
	return {
		...variablesOfTheSharedFolder(shared),
		npm_config_logs_dir: join(home, ...LOGS_OF_NPM_IN_THE_HOME_OF_A_RUN),
	};
}

const keptFromTheHost = (host: Readonly<Record<string, string | undefined>>, name: string) => host[name] || undefined;

function valuesOfTheFixedNames(
	plan: Pick<SandboxPlan, "path" | "home" | "temp" | "developer">,
	host: Readonly<Record<string, string | undefined>>,
): Record<VariableThatTheCommandEnvironmentSets, string | undefined> {
	return {
		PATH: plan.path,
		HOME: plan.home,
		TMPDIR: plan.temp,
		SHELL: SHELL_IN_THE_SANDBOX,
		LANG: keptFromTheHost(host, "LANG"),
		TERM: keptFromTheHost(host, "TERM"),
		USER: keptFromTheHost(host, "USER"),
		LOGNAME: keptFromTheHost(host, "LOGNAME"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		DEVELOPER_DIR: plan.developer?.folder,
		SDKROOT: plan.developer?.sdk,
	};
}

export function commandEnvironment(
	plan: Pick<SandboxPlan, "path" | "home" | "temp" | "developer" | "shared">,
	host: Readonly<Record<string, string | undefined>>,
	sandbox: SandboxOfACommand,
	ofTheMachine: CommandVariables,
): Record<string, string> {
	const fixed = Object.entries(valuesOfTheFixedNames(plan, host)).flatMap(([name, value]) =>
		value === undefined ? [] : [[name, value]],
	);
	const ofTheSharedFolder = variablesOfARunWithASharedFolder(plan.shared, plan.home);
	return {
		...ofTheSharedFolder,
		...ofTheMachine,
		...Object.fromEntries(fixed),
		[INSIDE_THE_SANDBOX_VARIABLE]: sandbox,
	};
}
