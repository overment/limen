import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { complaintLine, MOST_COMPLAINT_BYTES } from "../extension/complain.ts";
import { COMPLAINT_FILES, inPrivateRecord, LOCAL_RUN_FILE, saveOnce } from "../extension/record.ts";
import { outcomesOf, type Role } from "../extension/roles.ts";
import { SANDBOX_NAMES } from "../extension/sandbox-settings.ts";
import { runId } from "../github/names.ts";
import { IN_PLACE_OF_A_SECRET, withoutSecrets } from "../github/without-secrets.ts";
import { OUTCOMES_THAT_THE_LOOP_WRITES, type RunMark } from "../loop/world.ts";
import { REPOSITORY_NAME } from "./config.ts";
import { secretsOfTheMachine } from "./engine.ts";
import type { RunInTheFolder } from "./machine.ts";
import { MOST_LOCAL_BYTES } from "./publication-receipt.ts";
import { type LocalRunFacts, localRunFrom, matchesRunFolder, runFolderOf } from "./run-folder.ts";
import { type Host, repositoryName } from "./tick-state.ts";

export const FRICTION_FILE = "friction.json";
export const BUILD_ID = /^[a-f0-9]{7,40}$/;
export const knownOutcome = (role: Role, outcome: string) =>
	[...outcomesOf(role), ...OUTCOMES_THAT_THE_LOOP_WRITES, "publication-failed"].includes(outcome);
export const machineAlias = (name: string) => /^[a-zA-Z0-9_.-]{1,100}$/.test(name) && withoutSecrets(name) === name;

export const feedbackRepository = (name: unknown): name is string =>
	typeof name === "string" && name.length <= 160 && REPOSITORY_NAME.test(name) && withoutSecrets(name) === name;

export function frictionIdentity(name: string, facts: LocalRunFacts) {
	const { repository, issue, attempt, sandbox, started } = facts;
	const role = facts.review ? "reviewer" : "builder";
	if (
		!matchesRunFolder(name, facts) ||
		facts.run !== runId({ repository: repositoryName(repository), issue, role, attempt }) ||
		!feedbackRepository(repository) ||
		(role === "reviewer" && facts.checksFailedRepair) ||
		![issue, attempt, started].every((n) => Number.isSafeInteger(n) && n > 0) ||
		!SANDBOX_NAMES.some((value) => value === sandbox)
	) {
		return undefined;
	}
	return { repository, issue, attempt, role, sandbox, checksFailedRepair: facts.checksFailedRepair === true } as const;
}

export function complaintForFeedback(value: unknown, secrets: readonly string[] = []) {
	const line = complaintLine(value);
	if (!line) {
		return undefined;
	}
	const clean = /[/\\]/.test(line) ? "[path withheld]" : withoutSecrets(line, secrets);
	return complaintLine(clean) ?? IN_PLACE_OF_A_SECRET;
}

function feedbackText(dir: string, name: string) {
	const file = join(dir, name);
	const slot = name !== LOCAL_RUN_FILE;
	const limit = slot ? MOST_COMPLAINT_BYTES : MOST_LOCAL_BYTES;
	const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (!before?.isFile() || before.nlink !== 1n || before.size > limit || (slot && (before.mode & 0o7777n) !== 0o600n)) {
		return undefined;
	}
	const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const info = fstatSync(fd, { bigint: true });
		if (
			info.dev !== before.dev ||
			info.ino !== before.ino ||
			info.nlink !== 1n ||
			info.size !== before.size ||
			info.ctimeNs !== before.ctimeNs ||
			Number(info.uid) !== process.geteuid?.()
		) {
			return undefined;
		}
		const data = Buffer.alloc(Number(before.size) + 1);
		const bytes = readSync(fd, data);
		if (bytes !== Number(info.size) || fstatSync(fd, { bigint: true }).ctimeNs !== info.ctimeNs) {
			return undefined;
		}
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, bytes));
	} finally {
		closeSync(fd);
	}
}

function complaintsIn(dir: string, secrets: readonly string[]) {
	const lines = [];
	for (const name of COMPLAINT_FILES) {
		try {
			const text = feedbackText(dir, name);
			const line = text && complaintLine(text) === text ? complaintForFeedback(text, secrets) : undefined;
			if (line) {
				lines.push(line);
			}
		} catch {}
	}
	return lines;
}

type FeedbackHost = Pick<Host, "machine" | "repository" | "runsRoot"> & {
	readonly engine: Pick<Host["engine"], "environment">;
};

export function keepFriction(host: FeedbackHost, local: RunInTheFolder, mark: RunMark) {
	try {
		const { facts, folder, name } = local;
		const identity = frictionIdentity(name, facts);
		const outcome = mark.publicationFailed ? "publication-failed" : mark.outcome;
		if (
			!identity ||
			mark.state !== "ended" ||
			!mark.endedAt ||
			!Number.isSafeInteger(mark.endedAt) ||
			mark.endedAt < facts.started ||
			mark.machine !== host.machine ||
			!machineAlias(mark.machine) ||
			facts.repository !== host.repository ||
			facts.run !== mark.run ||
			facts.attempt !== mark.attempt ||
			identity.role !== mark.role ||
			!knownOutcome(mark.role, outcome) ||
			folder.record !== runFolderOf(host.runsRoot, name).record
		) {
			return;
		}
		inPrivateRecord(folder.record, (dir) => {
			const text = feedbackText(dir, LOCAL_RUN_FILE);
			const current = text && localRunFrom(text, LOCAL_RUN_FILE);
			if (
				!current ||
				current.started !== facts.started ||
				!isDeepStrictEqual(frictionIdentity(name, current), identity)
			) {
				return;
			}
			const data = {
				schema: 1,
				...identity,
				machine: mark.machine,
				build: mark.build && BUILD_ID.test(mark.build) ? mark.build : null,
				endedAt: mark.endedAt,
				outcome,
				untrustedComplaints: complaintsIn(dir, secretsOfTheMachine(host.engine.environment)),
			};
			saveOnce(dir, [FRICTION_FILE], `${JSON.stringify(data)}\n`);
		});
	} catch {
		return;
	}
}
