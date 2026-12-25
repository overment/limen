import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	AGENT_FOLDER_VARIABLE,
	agentFolderOf,
	type EngineToJudge,
	fieldsInTheFile,
	usesAntigravity,
} from "./own-tools.ts";

const ANTIGRAVITY_FOLDER = "antigravity-acp-provider";
const ANTIGRAVITY_SETTINGS = `${ANTIGRAVITY_FOLDER}/config.json`;
const ANTIGRAVITY_HOME = `${ANTIGRAVITY_FOLDER}/gemini`;
const ANTIGRAVITY_LOGIN = `${ANTIGRAVITY_HOME}/antigravity-acp`;
const ONLY_THE_OWNER = 0o700;
const ONLY_THE_TOOLS_OF_THE_RUN = {
	enabledTools: [],
	nativeWorkflows: false,
	permissions: "yolo",
	toolActivity: "compact",
} as const;

export function settingsOfTheProvider(engine: EngineToJudge, folder: string): Readonly<Record<string, string>> {
	if (!usesAntigravity(engine)) {
		return {};
	}
	const ofTheOwner = agentFolderOf(engine.environment);
	const names = existsSync(ofTheOwner) ? readdirSync(ofTheOwner) : [];
	mkdirSync(join(folder, ANTIGRAVITY_HOME), { recursive: true, mode: ONLY_THE_OWNER });
	for (const name of names.filter((each) => each !== ANTIGRAVITY_FOLDER)) {
		symlinkSync(join(ofTheOwner, name), join(folder, name));
	}
	if (existsSync(join(ofTheOwner, ANTIGRAVITY_LOGIN))) {
		symlinkSync(join(ofTheOwner, ANTIGRAVITY_LOGIN), join(folder, ANTIGRAVITY_LOGIN));
	}
	const ofTheRun = { ...fieldsInTheFile(join(ofTheOwner, ANTIGRAVITY_SETTINGS)), ...ONLY_THE_TOOLS_OF_THE_RUN };
	writeFileSync(join(folder, ANTIGRAVITY_SETTINGS), `${JSON.stringify(ofTheRun, null, 2)}\n`);
	return { [AGENT_FOLDER_VARIABLE]: folder };
}
