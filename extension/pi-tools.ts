import type { EditOperations, ImageTypeOfAFile, ReadOperations, WriteOperations } from "./guarded-files.ts";

export type ShellSpawn = {
	readonly command: string;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
};
export type ToolOfPi = {
	readonly name: string;
	readonly description?: string;
	readonly parameters?: object;
	execute(id: string, params: unknown, signal: unknown, update: unknown, context?: object): Promise<unknown>;
};
export type ShellOptions = {
	readonly exposeSessionEnvironment: false;
	readonly spawnHook: (spawn: ShellSpawn) => ShellSpawn;
};
type SkillDiagnostic = {
	readonly collision?: { readonly name: string; readonly winnerPath: string; readonly loserPath: string };
};
export type PiToolFactories = {
	loadSkills?(options: { cwd: string; agentDir: string; skillPaths: string[]; includeDefaults: false }): {
		readonly diagnostics: readonly SkillDiagnostic[];
	};
	createBashToolDefinition(cwd: string, options?: ShellOptions): ToolOfPi;
	createReadToolDefinition(cwd: string, options?: { readonly operations: ReadOperations }): ToolOfPi;
	createWriteToolDefinition(cwd: string, options?: { readonly operations: WriteOperations }): ToolOfPi;
	createEditToolDefinition(cwd: string, options?: { readonly operations: EditOperations }): ToolOfPi;
	readonly detectSupportedImageMimeTypeFromFile?: ImageTypeOfAFile;
};

const PACKAGE_OF_PI = "@earendil-works/pi-coding-agent";
const FACTORIES_THE_SANDBOX_NEEDS = [
	"createBashToolDefinition",
	"createReadToolDefinition",
	"createWriteToolDefinition",
	"createEditToolDefinition",
] as const;

const missingFactoriesOf = (loaded: unknown) =>
	FACTORIES_THE_SANDBOX_NEEDS.filter(
		(name) => typeof loaded !== "object" || loaded === null || typeof Reflect.get(loaded, name) !== "function",
	);

export const imageTypeOfAFileIn = (factories: PiToolFactories): ImageTypeOfAFile | undefined => {
	const detect = factories.detectSupportedImageMimeTypeFromFile;
	return typeof detect === "function" ? detect : undefined;
};

function holdsTheFactories(loaded: unknown): loaded is PiToolFactories {
	return missingFactoriesOf(loaded).length === 0;
}

export async function loadPiToolFactories(specifier: string = PACKAGE_OF_PI): Promise<PiToolFactories> {
	let loaded: unknown;
	try {
		loaded = await import(specifier);
	} catch (error) {
		const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
		throw new Error(`The sandbox cannot load ${specifier}, which only the engine provides: ${reason}`);
	}
	if (!holdsTheFactories(loaded)) {
		throw new Error(`The sandbox needs ${missingFactoriesOf(loaded).join(", ")} from ${specifier}, and it is missing.`);
	}
	return loaded;
}
