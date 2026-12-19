import { type MountedCopy, stageMountedCopy } from "./mounted-copy.ts";
import { checkDestination, type PrivateCopy, stagePrivateCopy } from "./private-copy.ts";
import { checkedMountParents } from "./private-destinations.ts";
import { MOST_OUTPUTS } from "./private-paths.ts";

type Result = "ok" | "missing" | "unknown" | "timeout" | "failed";
export type Job = {
	readonly access: "read-only" | "prepare";
	readonly currentKey: () => string | undefined;
	readonly run: (step: "check" | "prepare", signal: AbortSignal) => Promise<Result>;
};

type Copy = PrivateCopy | MountedCopy;
type Stage = ReturnType<typeof stagePrivateCopy>;
const MOST_MS_PER_JOB = 30_000;

export type PreparationControl = {
	readonly signal: AbortSignal;
	readonly cancelled: () => boolean;
	readonly deadline: number;
};

function copiesOf(request?: Copy | readonly Copy[]): readonly Copy[] | undefined {
	if (request === undefined) {
		return [];
	}
	const list: readonly Copy[] = Array.isArray(request) ? request : [request];
	if (!list.length || list.length > MOST_OUTPUTS) {
		return undefined;
	}
	const outputs = new Set<string>();
	const copies: Copy[] = [];
	for (const copy of list) {
		if (copy.layout === "mounted-v1") {
			return list.length === 1 ? [{ ...copy, mounts: structuredClone(copy.mounts) }] : undefined;
		}
		const output = copy.output.toLowerCase();
		if (copy.checkout !== list[0]?.checkout || outputs.has(output)) {
			return undefined;
		}
		outputs.add(output);
		copies.push({ ...copy });
	}
	return copies;
}

function preparationClock(control?: PreparationControl) {
	const controller = new AbortController();
	const { signal } = controller;
	const now = performance.now();
	const delay = Math.min(MOST_MS_PER_JOB, (control?.deadline ?? Infinity) - now);
	const deadline = Math.min(now + MOST_MS_PER_JOB, control?.deadline ?? Infinity);
	if (!Number.isFinite(deadline)) {
		throw Error("Invalid private preparation deadline");
	}
	let reason: "cancelled" | "timeout" = "timeout";
	function cancel() {
		if (!signal.aborted) {
			reason = "cancelled";
			controller.abort();
		}
	}
	const timer = setTimeout(() => controller.abort(), Math.max(0, delay));
	control?.signal.addEventListener("abort", cancel, { once: true });
	function requireTime() {
		if (control?.signal.aborted || control?.cancelled()) {
			cancel();
		}
		if (performance.now() >= deadline) {
			controller.abort();
		}
		signal.throwIfAborted();
	}
	function close() {
		clearTimeout(timer);
		control?.signal.removeEventListener("abort", cancel);
	}
	function failure() {
		try {
			requireTime();
		} catch {
			return signal.aborted ? reason : "unknown";
		}
		return "unknown";
	}
	return { signal, requireTime, close, failure };
}

function checkDestinations(copies: readonly Copy[], requireTime: () => void) {
	for (const copy of copies) {
		requireTime();
		if (copy.layout === "mounted-v1") {
			checkedMountParents(copy.git, copy.checkout, copy.mounts, requireTime);
		} else {
			checkDestination(copy);
		}
	}
}

async function prepare(job: Job, copies: readonly Copy[], staged: Stage[], clock: ReturnType<typeof preparationClock>) {
	const { signal, requireTime } = clock;
	requireTime();
	const access = job.access;
	const key = job.currentKey();
	if (!key || copies.some((copy) => copy.key !== key)) {
		return "unqualified";
	}
	function current() {
		requireTime();
		const same = job.currentKey() === key && job.access === access;
		requireTime();
		return same;
	}
	async function step(action: "check" | "prepare") {
		requireTime();
		const result = await job.run(action, signal);
		requireTime();
		return ["ok", "missing", "failed", "timeout"].includes(result) ? result : "unknown";
	}
	checkDestinations(copies, requireTime);
	let result = await step("check");
	if (result === "missing") {
		if (access !== "prepare") {
			return "not-permitted";
		}
		if (!current()) {
			return "changed";
		}
		result = copies.length ? restore(copies, staged, requireTime) : await step("prepare");
		if (result !== "ok") {
			return result;
		}
		if (!current()) {
			return "changed";
		}
		result = await step("check");
	}
	if (result !== "ok") {
		return result;
	}
	for (const stage of staged) {
		stage.verify();
	}
	if (!current()) {
		return "changed";
	}
	return staged.length === copies.length ? "ready" : "unqualified";
}

function restore(copies: readonly Copy[], staged: Stage[], requireTime: () => void) {
	for (const copy of copies) {
		requireTime();
		staged.push(
			copy.layout === "mounted-v1" ? stageMountedCopy(copy, requireTime) : stagePrivateCopy(copy, requireTime),
		);
	}
	return "ok" as const;
}

function finish(stages: Stage[], action: "release" | "discard") {
	let complete = true;
	for (const stage of stages.toReversed()) {
		try {
			stage[action]();
		} catch {
			complete = false;
		}
	}
	return complete;
}

export async function preparePrivateJob(job: Job, request?: Copy | readonly Copy[], control?: PreparationControl) {
	const staged: Stage[] = [];
	let result: Awaited<ReturnType<typeof prepare>> | "cancelled";
	try {
		const copies = copiesOf(request);
		if (!copies) {
			return "unqualified";
		}
		const clock = preparationClock(control);
		try {
			const work = prepare(job, copies, staged, clock);
			const expired = new Promise<"timeout">((resolve) => {
				clock.signal.addEventListener("abort", () => resolve("timeout"), { once: true });
			});
			result = await (control ? work : Promise.race([work, expired]));
			if (result !== "failed") {
				clock.requireTime();
			}
		} catch {
			result = clock.failure();
		} finally {
			clock.close();
		}
	} catch {
		result = "unknown";
	}
	if (!finish(staged, result === "ready" ? "release" : "discard")) {
		return result === "failed" ? "failed" : "unknown";
	}
	return result;
}
