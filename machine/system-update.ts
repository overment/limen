import { randomUUID } from "node:crypto";
import {
	closeSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cleanCommitOfTheCopy } from "../host/build.ts";
import { messageOf } from "../host/error-facts.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { drainFileIn, readRunsFolder, runsToDrain, workToRecover } from "../host/machine.ts";
import { drainIdentity } from "../host/release-path.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { pollProof, pollReceipt, systemDrain, systemGuard } from "../host/system-drain.ts";
import { readConfig } from "./reading.ts";
import { gitOfTheCopy, pinnedSource, pinProblem, updateReport, whyTheCopyCannotMove } from "./update.ts";
import type { ApplyFacts } from "./update-apply.ts";
import { legacyDotRuns } from "./update-legacy.ts";
import { moveTo, restoreCopy } from "./update-rollback.ts";
import { watchState } from "./watch-receipt.ts";

type Service = {
	readonly unit: string;
	readonly interrupt: AbortSignal;
	readonly service: (request: "stop" | "start" | "status") => Promise<number>;
	readonly tell: (line: string) => void;
};

type Update = Service & {
	readonly facts: ApplyFacts;
	readonly runs: string;
	readonly repositories: readonly string[];
	readonly old: string;
	readonly target: string;
	readonly config: ReturnType<typeof configuration>;
};

const MOST_MS_TO_PUBLISH = 300_000;
const MOST_MS_TO_START = 120_000;
const STABLE_MS = 5000;
const exists = (file: string) => !!lstatSync(file, { throwIfNoEntry: false });

function configuration(file: string) {
	const read = () => {
		if (!lstatSync(file).isFile()) {
			throw new Error(`Expected a regular file at ${file}.`);
		}
		return readFileSync(file);
	};
	const original = read();
	const backup = `${file}.${randomUUID()}.before-update`;
	const save = (path: string, data: Buffer) => writeFileSync(path, data, { mode: 0o600, flag: "wx" });
	return {
		check() {
			if (!original.equals(read())) {
				throw new Error(`${file} changed during update.`);
			}
		},
		backup() {
			save(backup, original);
			return backup;
		},
		restore(tell: Service["tell"]) {
			if (exists(file)) {
				const current = read();
				if (original.equals(current)) {
					return;
				}
				save(`${backup}.changed`, current);
				tell(`Saved changed configuration at ${backup}.changed.`);
			}
			save(`${backup}.restore`, original);
			renameSync(`${backup}.restore`, file);
		},
	};
}

function guardOf(runs: string) {
	const guard = systemGuard(runs);
	mkdirSync(guard, { mode: 0o700 });
	let drain: string;
	try {
		const fd = openSync(drainFileIn(runs), "wx", 0o600);
		try {
			drain = drainIdentity(fstatSync(fd, { bigint: true }));
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		rmdirSync(guard);
		throw error;
	}
	const check = () => {
		if (systemDrain(runs) !== drain || !lstatSync(guard).isDirectory()) {
			throw new Error("The system update drain changed. Inspect it before restarting.");
		}
	};
	return {
		check,
		drain,
		end() {
			check();
			rmSync(pollReceipt(runs), { force: true });
			rmdirSync(guard);
			rmSync(drainFileIn(runs));
		},
	};
}

type Guard = ReturnType<typeof guardOf>;

function inventory(runs: string) {
	const { runs: records, others } = readRunsFolder(runs);
	const { uncertain, pending } = legacyDotRuns(runs);
	const unknown = uncertain[0] ?? others[0]?.name;
	if (unknown) {
		throw new Error(`Cannot verify work in ${unknown}.`);
	}
	return [...pending, ...runsToDrain(runs, records)];
}

function installed(facts: ApplyFacts) {
	const head = cleanCommitOfTheCopy(facts.program("git"), facts.copy);
	const problem = whyTheCopyCannotMove(facts, head, true);
	if (!head || problem) {
		throw new Error(problem ?? "Cannot verify the clean installed commit.");
	}
	return head;
}

function state(runs: string) {
	return watchState({ path: runs, device: statSync(runs, { bigint: true }).dev });
}

async function currentWatch(update: Update, expected?: number) {
	const pid = await update.service("status");
	const lock = state(update.runs);
	if (!pid || lock.pid !== pid || lock.watchCommit !== update.old || (expected && expected !== pid)) {
		throw new Error("Unit PID, live runs lock and installed startup commit must agree.");
	}
	return pid;
}

function hasPoll({ runs, repositories }: Update, drain: string) {
	if (!exists(pollReceipt(runs))) {
		return false;
	}
	const lock = readFileSync(join(runs, WATCH_LOCK_FILE), "utf8");
	return readFileSync(pollReceipt(runs), "utf8") === pollProof(drain, lock, repositories);
}

async function verifyLaunch(update: Update, commit: string, guard?: Guard) {
	const { service, runs, facts, config } = update;
	const end = facts.now() + MOST_MS_TO_START;
	let since = facts.now();
	let previous: number | undefined;
	while (facts.now() < end) {
		const pid = await service("status");
		const lock = state(runs);
		if (!pid || pid !== lock.pid || lock.watchCommit !== commit) {
			previous = undefined;
		} else if (pid !== previous) {
			since = facts.now();
			previous = pid;
		} else if (facts.now() - since >= STABLE_MS && (!guard || hasPoll(update, guard.drain))) {
			config.check();
			if (installed(facts) !== commit || (await service("status")) !== pid) {
				throw new Error("The unit or checkout changed during verification.");
			}
			const final = state(runs);
			if (final.pid !== pid || final.watchCommit !== commit) {
				throw new Error("The watch receipt changed during verification.");
			}
			return pid;
		}
		await facts.sleep(1000);
	}
	throw new Error(`Watch at ${commit} did not confirm startup${guard ? " and all repository polls" : ""}.`);
}

async function requireStopped({ runs, service }: Update) {
	const lock = state(runs);
	if ((await service("status")) !== 0 || !["absent", "stale"].includes(lock.watchLock)) {
		throw new Error("Cannot confirm the service and watch stopped.");
	}
}

async function restore(update: Update, guard: Guard, launched: boolean) {
	const { facts, target, old, service, config, tell, runs } = update;
	guard.check();
	if (launched) {
		if (inventory(runs).length) {
			throw new Error("New work needs the replacement. Do not stop it.");
		}
		await service("stop");
	}
	await requireStopped(update);
	const head = installed(facts);
	if (head !== old) {
		const problem = restoreCopy(facts, target, old);
		if (problem || installed(facts) !== old) {
			throw new Error(problem ?? "Failed to restore the previous commit.");
		}
	}
	config.restore(tell);
	guard.end();
	await service("start");
	const pid = await verifyLaunch(update, old);
	tell(`Restored ${old} and the old configuration. Watch PID ${pid} holds ${runs}.`);
}

function checkSource({ facts, old, target }: Update) {
	const changed = pinProblem(facts, target);
	if (changed || installed(facts) !== old) {
		throw new Error(changed ?? "The installation changed during the drain.");
	}
}

async function switchWatch(update: Update, guard: Guard) {
	const { facts, old, target, service, config, tell } = update;
	let launched = false;
	try {
		await service("stop");
		await requireStopped(update);
		guard.check();
		config.check();
		checkSource(update);
		if (inventory(update.runs).length) {
			throw new Error("Unfinished work after service stop. Do not move the checkout.");
		}
		const failure = moveTo(facts, target);
		if (failure || installed(facts) !== target) {
			throw new Error(failure ?? "Cannot confirm the pinned checkout.");
		}
		guard.check();
		config.check();
		launched = true;
		await service("start");
		const pid = await verifyLaunch(update, target, guard);
		tell(`Watch PID ${pid} at ${target} holds ${update.runs}. Polled: ${update.repositories.join(", ")}.`);
	} catch (error) {
		tell(`Update failed: ${messageOf(error)} Trying to restore ${old}.`);
		try {
			await restore(update, guard, launched);
		} catch (failure) {
			throw new Error(`Manual recovery required: ${messageOf(failure)} Check the unit, checkout, drain and backup.`);
		}
		return 1;
	}
	guard.end();
	return 0;
}

async function apply(update: Update, pid: number, waitMs: number) {
	const { facts, config, runs, old, target, tell } = update;
	const report = await updateReport(facts);
	if (report.outcome !== "ready" || report.newest?.commit !== target) {
		throw new Error(report.findings.find((finding) => finding.status === "fail")?.detail ?? "Update not ready.");
	}
	if (gitOfTheCopy(facts)(["cat-file", "-e", `${target}:host/system-drain.ts`]).status !== 0) {
		throw new Error("The candidate does not support a guarded system restart.");
	}
	config.check();
	const guard = guardOf(runs);
	try {
		const end = facts.now() + waitMs;
		tell(`Draining for up to ${waitMs / 1000} seconds.`);
		while (inventory(runs).length) {
			update.interrupt.throwIfAborted();
			guard.check();
			if (facts.now() >= end) {
				throw new Error("Drain timed out.");
			}
			await facts.sleep(5000, update.interrupt);
		}
		update.interrupt.throwIfAborted();
		checkSource(update);
		config.check();
		tell(`Configuration backup: ${config.backup()}`);
		await currentWatch(update, pid);
		update.interrupt.throwIfAborted();
		guard.check();
	} catch (error) {
		guard.end();
		await currentWatch(update, pid);
		config.check();
		throw new Error(`${messageOf(error)} ${old} is still running with the old configuration. Removed update drain.`);
	}
	return switchWatch(update, guard);
}

export async function updateSystemService(facts: ApplyFacts, service: Service, yes: boolean) {
	const { pin } = facts;
	const git = gitOfTheCopy(facts);
	const origin = git(["remote", "get-url", "origin"]);
	if (!pin || origin.status || !pinnedSource(git, origin.stdout.trim(), pin.repository)) {
		throw new Error("The installation must be on main with the pinned GitHub origin.");
	}
	const { runs, configFile } = limenPlacesOf(facts);
	const config = configuration(configFile);
	const read = readConfig(facts);
	if (read.kind !== "read" || read.config.runsFolder !== facts.runsFolder) {
		throw new Error("Cannot confirm the worker configuration and runs folder.");
	}
	const { repositories, limits } = read.config;
	const old = installed(facts);
	const update = { ...service, facts, runs, config, repositories, old, target: pin.commit };
	service.tell(`${service.unit}: installed ${old}, target ${pin.commit}. Runs: ${runs}`);
	service.tell(`Live or unfinished runs: ${inventory(runs).map(workToRecover).join("; ") || "none"}.`);
	const pid = await currentWatch(update);
	if (exists(drainFileIn(runs)) || exists(systemGuard(runs))) {
		throw new Error("Existing drain or system update. Check it before proceeding.");
	}
	if (old === pin.commit) {
		service.tell(`Watch PID ${pid} is already at the target. Nothing changed.`);
		return 0;
	}
	const waitMs = (limits?.mostRunMs ?? PROPOSED_LIMITS.mostRunMs) + MOST_MS_TO_PUBLISH;
	if (!yes) {
		service.tell(`Nothing changed. --yes will fetch and stage the pin, then drain for up to ${waitMs / 1000} s.`);
		service.tell(`It will back up ${configFile}, stop ${service.unit}, fast-forward and restart.`);
		service.tell(`It will verify the new watch and polls: ${repositories.join(", ")}.`);
		return 2;
	}
	return apply(update, pid, waitMs);
}
