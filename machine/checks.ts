import { ENGINE_BINARY_WHEN_NONE_IS_NAMED } from "../host/engine.ts";
import type { Exec } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import type { Check } from "./check.ts";
import { appCheck, installedCheck } from "./check-app.ts";
import { contextCheck } from "./check-context.ts";
import { engineCheck } from "./check-engine.ts";
import {
	A_PERSON_OPENS_THE_PREPARE_PULL_REQUEST,
	configCheck,
	ghCheck,
	gitCheck,
	nodeCheck,
	piCheck,
} from "./check-machine.ts";
import {
	instructionsCheck,
	issuesCheck,
	labelsCheck,
	mergeMethodCheck,
	reachCheck,
	ruleCheck,
	secretsCheck,
} from "./check-repository.ts";
import { nodeInsideCheck, runsFolderCheck, sandboxCheck } from "./check-sandbox.ts";
import type { NodeFacts } from "./doctor-facts.ts";
import type { Reading } from "./reading.ts";

export type MachineFacts = NodeFacts & { readonly nodePath: string; readonly program: (binary: string) => Exec };
type MachineOptions = { readonly engine: boolean };

export function doctorChecks(reading: Reading, options: MachineOptions): readonly Check[] {
	const { facts } = reading;
	const { environment } = facts;
	const { runs } = limenPlacesOf(facts);
	const sandbox = { choice: reading.settings().sandbox, program: facts.program, environment };
	return [
		nodeCheck(facts),
		gitCheck(facts.program("git"), facts.platform),
		ghCheck(reading.login),
		piCheck(facts.program(ENGINE_BINARY_WHEN_NONE_IS_NAMED)),
		configCheck(reading),
		sandboxCheck(sandbox),
		nodeInsideCheck({ ...sandbox, home: facts.home, nodePath: facts.nodePath }),
		runsFolderCheck({ ...sandbox, home: facts.home, runs }),
		appCheck(reading, "builder"),
		appCheck(reading, "reviewer"),
		engineCheck(facts, reading.settings(), options.engine),
	];
}

type RepoAddOptions = { readonly opensAPullRequest: boolean };

export const prerequisitesOfARepository = (reading: Reading, options: RepoAddOptions): readonly Check[] => [
	ghCheck(reading.login, options.opensAPullRequest ? A_PERSON_OPENS_THE_PREPARE_PULL_REQUEST : undefined),
	appCheck(reading, "builder"),
	appCheck(reading, "reviewer"),
];

type RepositoryCheckOptions = { readonly addedHere: boolean };

export const repositoryChecks = (
	reading: Reading,
	repository: string,
	options: RepositoryCheckOptions = { addedHere: false },
): readonly Check[] => [
	reachCheck(reading, repository),
	issuesCheck(reading, repository),
	installedCheck(reading, repository, "builder"),
	installedCheck(reading, repository, "reviewer"),
	...(options.addedHere ? [] : [labelsCheck(reading, repository)]),
	ruleCheck(reading, repository),
	contextCheck(reading, repository),
	mergeMethodCheck(reading, repository),
	secretsCheck(reading, repository),
	...(options.addedHere ? [] : [instructionsCheck(reading, repository)]),
];
