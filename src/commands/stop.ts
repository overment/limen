import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { closeHostedPane, hostedAgentStatus, hostedForegroundPid, stopHostedAgent } from "../integrations/herdr.ts";
import { SESSION_ID } from "../job/job.ts";
import { resolveJob } from "../job/lookup.ts";
import { appendLimenLog, finalizeJob, requestedTerminal } from "../job/record.ts";
import { pruneWorktrees, removeWorktree } from "../project/git.ts";
import {
	containEscapedDescendants,
	discoverEscapedDescendants,
	processGroupAlive,
	signalProcessGroup,
	waitForProcessGroup,
} from "../runtime/contain.ts";
import { startingJob } from "../runtime/reap.ts";
export async function stopCommand(args: readonly string[], cwd: string): Promise<void> {
	const query = args[0];
	if (!query) {
		throw new Error("stop requires a job id");
	}
	const { id, jobDir } = await resolveJob(cwd, query, "control");
	const state = await text(`${jobDir}/state`);
	const reason = args.slice(1).join(" ").trim() || "stopped by request";
	if (!state) {
		await stopUnstarted(jobDir, id, reason);
		return;
	}
	if (state !== "running") {
		console.log(`${id} is already ${state}`);
		return;
	}
	await appendLimenLog(jobDir, `stop requested: ${reason}`);
	const hostedTarget = await text(`${jobDir}/herdr/agent`);
	if (hostedTarget || (await text(`${jobDir}/hosted`))) {
		await stopHosted(jobDir, id, reason, hostedTarget);
		return;
	}
	const pid = Number((await readFile(`${jobDir}/pid`, "utf8")).trim());
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		throw new Error(`running job ${id} has no valid pid`);
	}
	// A wrapper in the start queue ends its own job with this reason at once; then this command finalizes nothing.
	const queued = existsSync(`${jobDir}/queued`);
	if (queued) {
		await writeFile(`${jobDir}/stop-requested`, `${reason}\n`);
	}
	// Complete the bounded ownership snapshot while the parent chain is intact, then signal. A Devin job's wrapper and a
	// queued one run no engine child, so they have no process tree to search and an empty one is no attribution loss.
	const childless = queued || (await text(`${jobDir}/engine`)) === "devin";
	const escaped = childless ? [] : await discoverEscapedDescendants(jobDir, pid, "during stop");
	const result = signalProcessGroup(pid, "SIGTERM");
	void containEscapedDescendants(jobDir, escaped, "after stop").catch((error: unknown) =>
		appendLimenLog(
			jobDir,
			`escaped cleanup unconfirmed after stop: ${error instanceof Error ? error.message : String(error)}`,
		),
	);
	void (async () => {
		if (result !== "missing" && !(await waitForProcessGroup(pid, 5_000))) {
			await appendLimenLog(jobDir, "TERM grace elapsed; sending KILL");
			signalProcessGroup(pid, "SIGKILL");
			await waitForProcessGroup(pid, 1_000);
		}
	})().catch(() => {});
	// Give a signaled wrapper one brief turn to publish its own terminal state before overwriting it.
	const turn = Date.now() + (queued ? 2_000 : 25);
	do {
		await new Promise((resolve) => setTimeout(resolve, 25));
	} while (queued && Date.now() < turn && (await text(`${jobDir}/state`)) === "running");
	const settledState = (await readFile(`${jobDir}/state`, "utf8")).trim();
	if (settledState !== "running") {
		await markCallerDelivered(jobDir);
		console.log(queued ? `${settledState} ${id}: ${reason}` : `${id} is already ${settledState}`);
		return;
	}
	await finalizeJob(jobDir, requestedTerminal(reason), reason);
	await markCallerDelivered(jobDir);
	console.log(`${requestedTerminal(reason)} ${id}: ${reason}`);
}
/**
 * A hosted job's owner ends it: the request is a file and the agent gets the stop keys. An engine that does not exit
 * within a third of the wait loses its pane, closed through Herdr, but only while the job's own engine runs in it:
 * Herdr gives old pane IDs to other panes, also after its restart. A job that its supervisor has not ended by the end
 * of the wait is ended here.
 */
async function stopHosted(jobDir: string, id: string, reason: string, hostedTarget: string): Promise<void> {
	await writeFile(`${jobDir}/stop-requested`, `${reason}\n`);
	if (hostedTarget) {
		stopHostedAgent(hostedTarget);
	}
	const pid = Number(await text(`${jobDir}/pid`));
	const pane = (await text(`${jobDir}/herdr/pane`)) || hostedTarget;
	const engine = Number(await text(`${jobDir}/engine-process`));
	const wait = Number(process.env.LIMEN_HOSTED_STOP_WAIT_MS) || 15_000;
	const [closeAt, deadline] = [Date.now() + wait / 3, Date.now() + wait];
	let closed = !pane;
	let left = "";
	while ((await text(`${jobDir}/state`)) === "running" && Date.now() < deadline) {
		const dead = !Number.isSafeInteger(pid) || pid <= 0 || !processGroupAlive(pid);
		if (dead && (!hostedTarget || hostedAgentStatus(hostedTarget) === "missing")) {
			break;
		}
		if (!closed && Date.now() >= closeAt) {
			closed = true;
			left = await closeOwnPane(jobDir, pane, engine);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	if (!closed && (await text(`${jobDir}/state`)) === "running") {
		left = await closeOwnPane(jobDir, pane, engine);
	}
	await finalizeJob(jobDir, requestedTerminal(reason), reason);
	await markCallerDelivered(jobDir);
	console.log(`${await text(`${jobDir}/state`)} ${id}: ${reason}${left ? `; ${left}` : ""}`);
}
/** Closes the pane when the job's own engine runs in it. Otherwise it leaves the pane alone and returns why. */
async function closeOwnPane(jobDir: string, pane: string, engine: number): Promise<string> {
	if (Number.isSafeInteger(engine) && engine > 0 && hostedForegroundPid(pane, engine) === "present") {
		await appendLimenLog(jobDir, `stop: the engine did not exit; closing pane ${pane}`);
		closeHostedPane(pane);
		return "";
	}
	const line = `pane ${pane} left alone: the job's engine does not run in it`;
	await appendLimenLog(jobDir, `stop: ${line}`);
	return line;
}
/**
 * A record with no state: its spawn was cut off after it wrote the record and before the job started. The job ends
 * failed and its half-made worktree goes. While the spawn still runs it can still start the job, so stop refuses.
 */
async function stopUnstarted(jobDir: string, id: string, reason: string): Promise<void> {
	if (await startingJob(jobDir)) {
		const spawner = await text(`${jobDir}/starting`);
		throw new Error(`${id} is still starting: its spawn runs as pid ${spawner}; stop it after the spawn returns`);
	}
	await finalizeJob(jobDir, "failed", `stopped before its spawn started it: ${reason}`);
	const worktree = await text(`${jobDir}/worktree`);
	const repo = await text(`${jobDir}/repo`);
	const root = resolve(jobDir, "..", "..", "..");
	const repository = repo ? join(root, repo) : root;
	if (worktree && existsSync(worktree)) {
		try {
			removeWorktree(repository, worktree);
		} catch {
			// Git never registered it: only a folder in the plant's worktree folder is removed.
			if (dirname(worktree) === join(dirname(repository), `.${basename(repository)}-limen-worktrees`)) {
				await rm(worktree, { recursive: true, force: true });
			}
		}
		pruneWorktrees(repository);
	}
	await markCallerDelivered(jobDir);
	console.log(
		`failed ${id}: stopped before its spawn started it: ${reason}${existsSync(worktree) ? "" : "; worktree removed"}`,
	);
}
async function markCallerDelivered(jobDir: string): Promise<void> {
	const session = process.env.PI_SESSION_ID?.trim();
	if (session && SESSION_ID.test(session)) {
		await mkdir(`${jobDir}/notify/delivered/${session}`, { recursive: true });
	}
}
function text(path: string): Promise<string> {
	return readFile(path, "utf8").then(
		(value) => value.trim(),
		() => "",
	);
}
