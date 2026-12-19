import { realpathSync } from "node:fs";
import { readMachineConfig, thisMachine } from "../host/config.ts";
import { saveSeed, seedFor } from "../host/dependency-seed.ts";
import { limenFoldersOf, limenPlacesOf } from "../host/limen-home.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { sandboxForStart } from "../host/settings.ts";

export function saveProjectDependencies(repository: string, trusted: string, output: string, inputs: string[]) {
	const machine = thisMachine();
	const places = { ...machine, environment: machine.environment ?? {} };
	const { configFile } = limenPlacesOf(places);
	const config = readMachineConfig({ path: configFile }, machine);
	if (typeof config === "string") {
		throw Error(config);
	}
	const sandbox = sandboxForStart(sandboxChoiceOf(config, machine), repository, configFile, machine);
	const seed = seedFor(limenFoldersOf(places).data, repository, sandbox);
	if (!seed) {
		throw Error("Expected an isolated sandbox");
	}
	saveSeed(seed, realpathSync(trusted), { inputs, output });
	return seed.slot;
}
