import { sameName } from "../github/names.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { type Finding, type NextCommand, requiredPassed, runChecks } from "./check.ts";
import { appsStepOf } from "./check-app.ts";
import { type EngineAsked, engineFlagFor } from "./check-engine.ts";
import { doctorChecks, repositoryChecks } from "./checks.ts";
import type { DoctorFacts } from "./doctor-facts.ts";
import { readIdentityOf } from "./read-identity.ts";
import { type Reading, readingAs, readingOf, repositoriesOf } from "./reading.ts";

type GroupOfARepository = {
	readonly repository: string;
	readonly inConfiguration: boolean;
	readonly findings: readonly Finding[];
};

const AGAIN = `${COMMAND_NAME} doctor`;
const failedRequired = (findings: readonly Finding[]) =>
	findings.find((each) => each.required && each.status === "fail");

function nextForTheMachine(reading: Reading, failed: Finding): NextCommand {
	if (failed.id === "builder") {
		return appsStepOf(reading);
	}
	const engine = engineFlagFor(failed.id);
	if (engine !== undefined) {
		return { command: `${AGAIN} ${engine}`, why: "Run it again after the fix of the engine." };
	}
	return { command: AGAIN, why: "Run it again after each fix above." };
}

function nextOfTheDoctor(
	reading: Reading,
	machine: readonly Finding[],
	groups: readonly GroupOfARepository[],
): NextCommand {
	const failedOnTheMachine = failedRequired(machine);
	if (failedOnTheMachine !== undefined) {
		return nextForTheMachine(reading, failedOnTheMachine);
	}
	const failedGroup = groups.find((group) => failedRequired(group.findings) !== undefined);
	if (failedGroup !== undefined) {
		return { command: `${AGAIN} --repo ${failedGroup.repository}`, why: "Run it again after the fix above." };
	}
	const notListed = groups.find((group) => !group.inConfiguration);
	if (notListed !== undefined) {
		return { command: `${COMMAND_NAME} repo add ${notListed.repository}`, why: "Add it to this machine." };
	}
	return { command: `${COMMAND_NAME} watch`, why: "Start the loop of this machine." };
}

type DoctorOptions = { readonly repository: string | undefined; readonly engine: EngineAsked };
export type DoctorReport = {
	readonly passed: boolean;
	readonly machine: readonly Finding[];
	readonly repositories: readonly GroupOfARepository[];
	readonly next: NextCommand;
};

async function checkRepositories(
	reading: Reading,
	names: readonly string[],
	before: readonly Finding[],
): Promise<GroupOfARepository[]> {
	const listed = repositoriesOf(reading.config());
	const groups: GroupOfARepository[] = [];
	for (const repository of names) {
		const identity = await readIdentityOf(reading, repository);
		const findings = await runChecks(repositoryChecks(readingAs(reading, identity), repository), before);
		groups.push({ repository, inConfiguration: listed.some((each) => sameName(each, repository)), findings });
	}
	return groups;
}

export const allFindings = (machine: readonly Finding[], groups: readonly GroupOfARepository[]) => [
	...machine,
	...groups.flatMap((group) => group.findings),
];

export async function doctorReport(facts: DoctorFacts, options: DoctorOptions): Promise<DoctorReport> {
	const reading = readingOf(facts);
	const machine = await runChecks(doctorChecks(reading, options));
	const names = options.repository === undefined ? repositoriesOf(reading.config()) : [options.repository];
	const repositories = reading.config().kind === "wrong" ? [] : await checkRepositories(reading, names, machine);
	return {
		passed: requiredPassed(allFindings(machine, repositories)),
		machine,
		repositories,
		next: nextOfTheDoctor(reading, machine, repositories),
	};
}
