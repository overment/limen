import { hash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { commentOnIssue } from "../github/gh.ts";
import {
	claimLanding,
	confirmLanding,
	LANDING_MS,
	type LandingLease,
	releaseLanding,
	renewLanding,
	reserveIntegration,
} from "../github/landing-lease.ts";
import { FIRST_FILE_OF_THE_PROJECT_TEXT, readRepositoryRule } from "../github/repository-rule.ts";
import { backoffOfTheStep } from "../loop/budget.ts";
import { confirmBatchMember, merge, type VerifiedLanding } from "./act-merge.ts";
import type { ArtifactBase } from "./base-artifacts.ts";
import { FULL_COMMIT } from "./build.ts";
import { messageOf } from "./error-facts.ts";
import { issueStillMatches } from "./issue-read.ts";
import { type Batch, type Verification, verifyLanding } from "./landing-check.ts";
import { landingContext } from "./landing-context.ts";
import { diagnosisFor } from "./landing-diagnosis.ts";
import { publishCombination } from "./landing-document.ts";
import { askIntegrator } from "./landing-integrator.ts";
import { landingTools } from "./landing-tools.ts";
import { drainsIn } from "./machine.ts";
import type { MachineOfTheSandbox } from "./sandbox-choice.ts";
import { currentMergeCheck, type Settings } from "./settings.ts";
import type { ActionOf, Host, TickState } from "./tick-state.ts";
import { sleepOrStop } from "./watch-wake.ts";

export type Ready = { readonly state: TickState; readonly action: ActionOf<"merge"> };
type Selection = { readonly base: ArtifactBase; readonly ready: readonly Ready[] };
type Print = (line: string) => void;
type Running = {
	readonly host: Host;
	readonly batch: Batch;
	readonly cancel: AbortController;
	readonly signal: AbortSignal;
	readonly confirm: () => void;
	lease: LandingLease;
	work?: Promise<void>;
	result?: Verification;
	confirmIntegration?: () => void;
};

function confirmRule({ state: { host, read } }: Ready) {
	const current = readRepositoryRule(host.gh, host.repository);
	const expected = read.view.landing;
	const paths = [FIRST_FILE_OF_THE_PROJECT_TEXT, ...current.context];
	if (
		current.problem ||
		!isDeepStrictEqual(current.rule, expected?.rule) ||
		!isDeepStrictEqual(paths, expected?.projectText)
	) {
		throw Error("The landing rule changed");
	}
}

const MERGEABILITY_RECHECKS_AFTER_ADVANCE_MS = [1000, 2000];

async function mergeMember(job: Running, member: Ready, verified: VerifiedLanding) {
	const { state, action } = member;
	let result = merge(state, action, verified);
	if (verified.base === job.batch.base) {
		return result.line;
	}
	for (const delay of MERGEABILITY_RECHECKS_AFTER_ADVANCE_MS) {
		if (!result.recomputing || job.host.now() + delay >= job.lease.expiresAt) {
			break;
		}
		await sleepOrStop(delay, job.signal);
		verified.confirm();
		confirmRule(member);
		result = merge(state, action, verified);
	}
	return result.line;
}

async function applyVerified(job: Running, selection: Selection, result: Verification, print: Print) {
	const { batch, lease, host } = job;
	const { branch } = batch;
	let tip = batch.base;
	function current(number: number) {
		const head = batch.heads.find(({ pullRequest }) => pullRequest === number);
		const member = selection.ready.find(({ action }) => isDeepStrictEqual(action, head));
		if (!member) {
			throw Error(`No current landing decision for #${number}`);
		}
		const confirm = () => {
			job.confirm();
			const writer = member.state.host;
			confirmLanding(writer.locks, lease, member.action.issue, { branch, commit: tip }, writer.now);
		};
		confirmRule(member);
		return { ...member, confirm };
	}
	if (result.dropped || result.combination) {
		if (!job.confirmIntegration) {
			throw Error("No verified integration assignment");
		}
		job.confirmIntegration();
	}
	if (result.dropped) {
		const { state, action, confirm } = current(result.dropped.pullRequest);
		const body = diagnosisFor(state, action, result.dropped.diagnosis);
		confirmBatchMember(state, action, { branch, base: tip, confirm });
		commentOnIssue(state.host.gh, state.host.repository, action.issue, body);
		print(`${host.repository}#${action.issue}: left #${action.pullRequest} for repair`);
	}
	if (!result.passed) {
		return;
	}
	for (const number of result.included) {
		const member = current(number);
		const { action, confirm } = member;
		const base = tip;
		const mergedAt = (commit: string) => {
			if (!FULL_COMMIT.test(commit)) {
				throw Error("No confirmed merge commit");
			}
			tip = commit;
		};
		const tree = result.trees[number];
		if (!tree || !FULL_COMMIT.test(tree)) {
			throw Error(`Missing verified tree for #${number}`);
		}
		const line = await mergeMember(job, member, { branch, base, tree, confirm, mergedAt });
		print(`${host.repository}#${action.issue}: ${line}`);
		if (tip === base) {
			return;
		}
	}
	if (result.combination) {
		const member = current(result.combination.pullRequest);
		const { action, state, confirm } = member;
		const beforePush = () => {
			confirmRule(member);
			confirmBatchMember(state, action, { branch, base: tip, confirm }, true);
			state.host.branchesToConfirm.add(action.pullRequest);
		};
		const commit = publishCombination(state.host.locks, tip, action, result.combination, beforePush);
		print(`${host.repository}#${action.issue}: resolved on ${commit}; waiting for fresh checks`);
	}
}

function start(job: Running, ready: readonly Ready[], verify: typeof verifyLanding) {
	const beforeCheck = () => {
		job.confirm();
		if (job.host.now() >= job.lease.expiresAt) {
			throw Error("Landing lease expired before the check");
		}
	};
	const { host, batch } = job;
	const confirmTasks = () => {
		beforeCheck();
		if (host.outage.pausedAt(host.now()) || ready.some(({ state }) => !issueStillMatches(host, state.read))) {
			throw Error("The engine is paused or an integration issue changed");
		}
	};
	job.work = verify(host, batch, job.signal, beforeCheck, undefined, async (scratch, evidence, stop) => {
		beforeCheck();
		const { context, access, confirmKnowledge } = await landingContext(host, batch, ready, evidence, stop);
		const confirm = () => {
			beforeCheck();
			confirmKnowledge();
		};
		job.confirmIntegration = () => {
			confirmTasks();
			confirmKnowledge();
		};
		const reserve = () => {
			confirmTasks();
			confirmKnowledge();
			reserveIntegration(host.locks, job.lease, { branch: batch.branch, commit: batch.base }, batch.heads, host.now);
			confirm();
		};
		const tools = landingTools(evidence.checkout, { ...access, confirm });
		return askIntegrator(host.engine, scratch, { ...evidence, ...context }, stop, reserve, tools);
	})
		.then((result) => {
			job.result = result;
		})
		.catch((error) => {
			job.result = { passed: false, conflicts: [], included: [], problem: messageOf(error) };
		})
		.finally(job.host.wake);
}

function stillReady({ batch }: Running, selection: Selection | undefined): selection is Selection {
	return (
		selection?.base.repositoryId === batch.repositoryId &&
		selection.base.commit === batch.base &&
		selection.base.branch === batch.branch &&
		batch.heads.every((head) => selection.ready.some((member) => isDeepStrictEqual(member.action, head)))
	);
}

function keepChecking(job: Running, selection: Selection | undefined) {
	if (!stillReady(job, selection)) {
		job.cancel.abort();
		return;
	}
	job.confirm();
	const now = job.host.now();
	if (now >= job.lease.expiresAt - LANDING_MS / 2) {
		job.lease = renewLanding(job.host.locks, job.lease, now);
	}
}

async function resultOf(job: Running, selection: Selection | undefined, print: Print) {
	const { host, result, lease } = job;
	if (!result || job.signal.aborted) {
		return "cancelled";
	}
	if (result.conflicts.length) {
		print(`${host.repository}: deferred conflicting pull requests: ${result.conflicts.join(", ")}`);
	}
	if ((result.passed || result.dropped) && stillReady(job, selection)) {
		try {
			await applyVerified(job, selection, result, print);
		} catch (error) {
			if (job.signal.aborted) {
				return "cancelled";
			}
			print(`${host.repository}: landing deferred: ${messageOf(error)}`);
			return host.now() + backoffOfTheStep(host.limits.retryBackoffMs, lease.attempt);
		}
	} else if (result.passed) {
		print(`${host.repository}: no current landing decision on the verified base`);
	}
	if (!result.passed) {
		print(`${host.repository}: landing attempt ${lease.attempt} failed: ${result.problem}`);
		return host.now() + backoffOfTheStep(host.limits.retryBackoffMs, lease.attempt);
	}
	return "passed";
}

export function landingBatches(
	settings: Settings,
	machine: MachineOfTheSandbox,
	print: Print,
	stop: AbortSignal,
	verify = verifyLanding,
) {
	const running = new Map<string, Running>();
	function begin({ ready, base }: Selection, room: () => boolean) {
		const first = ready[0];
		if (!first || !room()) {
			return;
		}
		const { host } = first.state;
		const { repository, now } = host;
		const check = currentMergeCheck(settings, repository, machine);
		if (host.targetBranch || host.taskOwnerId || !base.branch || !FULL_COMMIT.test(base.commit)) {
			print(`${repository}: landing needs a verified default branch`);
			return;
		}
		if (host.outage.pausedAt(now()) || drainsIn(host.runsRoot)) {
			return;
		}
		const heads = ready.map(({ action }) => action).sort((a, b) => a.pullRequest - b.pullRequest);
		const pairs = heads.map(({ pullRequest, head }) => [pullRequest, head]);
		const key = hash("sha256", JSON.stringify([host.build, base, pairs]));
		const batch = { key, repositoryId: base.repositoryId, branch: base.branch, base: base.commit, heads, check };
		const lease = claimLanding(host.locks, host.machine, key, now());
		if (typeof lease === "string") {
			print(`${repository}: ${lease}`);
			return;
		}
		const cancel = new AbortController();
		const signal = AbortSignal.any([stop, cancel.signal]);
		const confirm = () => {
			signal.throwIfAborted();
			currentMergeCheck(settings, repository, machine);
			if (drainsIn(host.runsRoot)) {
				throw Error("The machine is draining");
			}
		};
		const job = { host, batch, lease, confirm, cancel, signal };
		running.set(repository, job);
		print(`${repository}: checking ${heads.map(({ pullRequest }) => `#${pullRequest}`).join(", ")} on ${base.commit}`);
		start(job, ready, verify);
	}

	async function finish(job: Running, selection?: Selection) {
		const { host, lease } = job;
		running.delete(host.repository);
		const outcome = await resultOf(job, selection, print);
		releaseLanding(host.locks, lease, outcome);
	}

	async function afterTick(selections: ReadonlyMap<string, Selection>, room: () => boolean) {
		for (const repository of new Set([...running.keys(), ...selections.keys()])) {
			const job = running.get(repository);
			const selection = selections.get(repository);
			try {
				if (!job) {
					if (selection && !stop.aborted) {
						begin(selection, room);
					}
					continue;
				}
				if (job.result) {
					await finish(job, selection);
					continue;
				}
				keepChecking(job, selection);
			} catch (error) {
				job?.cancel.abort();
				print(`${repository}: landing deferred: ${messageOf(error)}`);
			}
		}
	}

	async function settled() {
		for (const job of running.values()) {
			job.cancel.abort();
			await job.work;
			try {
				await finish(job);
			} catch (error) {
				print(`${job.host.repository}: landing lease not released: ${messageOf(error)}`);
			}
		}
	}
	return { afterTick, settled };
}
