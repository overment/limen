import { isAbsolute, join } from "node:path";

export type Environment = Readonly<Record<string, string | undefined>>;

export const withoutLangfuseVariables = (environment: Environment) =>
	Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith("LIMEN_LANGFUSE_")));

type HomeFacts = {
	readonly home: string;
	readonly environment: Environment;
	readonly runsFolder?: string | undefined;
};
type LimenFolders = { readonly config: string; readonly data: string };
export type LimenPlaces = {
	readonly configFile: string;
	readonly appsFile: string;
	readonly keys: string;
	readonly runs: string;
	readonly locks: string;
	readonly localCopies: string;
	readonly watchLog: string;
};

export const APPS_FILE = "apps.json";
export const KEYS_FOLDER = "keys";
const FOLDER_OF_LIMEN_IN_A_BASE = "limen";
const FOLDER_OF_THE_LOCKS = "repositories";
const FOLDER_OF_THE_LOCAL_COPIES_IN_THE_RUNS_FOLDER = ".repositories";
const LOG_OF_THE_WATCH_OF_THE_SERVICE = "watch.log";

const namedFolder = (value: string | undefined) => (value !== undefined && isAbsolute(value) ? value : undefined);

export function limenFoldersOf({ home, environment }: HomeFacts): LimenFolders {
	return {
		config: join(namedFolder(environment.XDG_CONFIG_HOME) ?? join(home, ".config"), FOLDER_OF_LIMEN_IN_A_BASE),
		data: join(namedFolder(environment.XDG_DATA_HOME) ?? join(home, ".local", "share"), FOLDER_OF_LIMEN_IN_A_BASE),
	};
}

export function limenPlacesOf(facts: HomeFacts): LimenPlaces {
	const { config, data } = limenFoldersOf(facts);
	const { LIMEN_CONFIG, LIMEN_RUNS_DIR } = facts.environment;
	const runs = LIMEN_RUNS_DIR || facts.runsFolder || join(data, "runs");
	return {
		configFile: LIMEN_CONFIG || join(config, "config.json"),
		appsFile: join(config, APPS_FILE),
		keys: join(config, KEYS_FOLDER),
		runs,
		locks: join(data, FOLDER_OF_THE_LOCKS),
		localCopies: join(runs, FOLDER_OF_THE_LOCAL_COPIES_IN_THE_RUNS_FOLDER),
		watchLog: join(data, LOG_OF_THE_WATCH_OF_THE_SERVICE),
	};
}

export const variableThatNamesTheRuns = (runs: string): Readonly<Record<string, string>> => ({ LIMEN_RUNS_DIR: runs });
