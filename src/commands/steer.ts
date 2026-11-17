import { readdir, readFile } from "node:fs/promises";
import { resolveJob } from "../job/lookup.ts";
import { enqueueSteer } from "../job/steer-inbox.ts";
import { limenRoot } from "../project/git.ts";
import { processAlive, processGroupAlive } from "../runtime/contain.ts";
import { coordinatorWakeRoute, watches } from "./watch.ts";

const READY_WAIT_MS = 2_000;
// An idle agent takes a steer in well under a second; one in a tool call takes it when the call ends.
const READ_WAIT_MS = 3_000;

export async function steerCommand(args: readonly string[], cwd: string): Promise<void> {
	if (process.env.LIMEN_GROUP_ID) {
		throw new Error("group peer messages are informational; use group publish, not owner steering");
	}
	const running = args[0] === "--running";
	const message = args.slice(1).join(" ").trim();
	if (!message || (!running && !args[0])) {
		throw new Error(running ? "steer requires a message" : "steer requires a job id and a message");
	}
	const targets = running ? await watchedRunning(cwd) : [await resolveJob(cwd, args[0] ?? "", "control")];
	if (!targets.length) {
		console.log("nothing was reached");
		return;
	}
	const lines = await Promise.all(
		targets.map((target) =>
			deliver(target, message).then(
				(outcome) => `${target.id} · steer ${outcome}`,
				(error: unknown) => {
					if (!running) {
						throw error;
					}
					return `not reached ${target.id}`;
				},
			),
		),
	);
	console.log(lines.join("\n"));
}

async function deliver(target: { readonly id: string; readonly jobDir: string }, message: string): Promise<string> {
	const { id, jobDir } = target;
	const state = (await text(`${jobDir}/state`)) || "missing";
	if (state !== "running") {
		throw new Error(`${id} is already ${state}; not steered`);
	}
	const pid = Number(await text(`${jobDir}/pid`));
	if (!Number.isSafeInteger(pid) || pid <= 0 || !processGroupAlive(pid)) {
		throw new Error(`${id} is not running; not steered`);
	}
	if (!(await waitForSession(jobDir))) {
		throw new Error(`${id} not reached: no live session`);
	}
	const seq = await enqueueSteer(jobDir, message);
	const deadline = Date.now() + READ_WAIT_MS;
	while (Date.now() <= deadline) {
		if (await text(`${jobDir}/steer/delivered/${seq}/text`)) {
			return `${seq} · delivered`;
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	if (!(await liveSession(jobDir))) {
		return `${seq} · queued: not read yet (no live session)`;
	}
	const tool = (await text(`${jobDir}/activity`)) === "tool";
	return `${seq} · queued: not read yet${tool ? " (agent in a tool call)" : ""}`;
}

async function watchedRunning(cwd: string): Promise<ReadonlyArray<{ readonly id: string; readonly jobDir: string }>> {
	const route = coordinatorWakeRoute("steer --running", 'name the job instead: limen steer <id> "correction"');
	const jobsRoot = `${limenRoot(cwd)}/.limen/jobs`;
	const selected: Array<{ id: string; jobDir: string }> = [];
	for (const entry of await readdir(jobsRoot, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isDirectory()) {
			continue;
		}
		const jobDir = `${jobsRoot}/${entry.name}`;
		if ((await text(`${jobDir}/state`)) === "running" && (await watches(jobDir, route))) {
			selected.push({ id: entry.name, jobDir });
		}
	}
	return selected;
}

/** The steering hook writes its pid in `steer/ready` at session start and removes it at session end. */
async function waitForSession(jobDir: string): Promise<boolean> {
	const deadline = Date.now() + READY_WAIT_MS;
	while (Date.now() <= deadline) {
		if (await text(`${jobDir}/steer/ready`)) {
			return liveSession(jobDir);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
}

async function liveSession(jobDir: string): Promise<boolean> {
	const ready = await text(`${jobDir}/steer/ready`);
	// A hook before F969 wrote `1` and never removed it; such a record reads as live, as it did then.
	return ready === "1" || (/^\d+$/.test(ready) && processAlive(Number(ready)));
}

function text(path: string): Promise<string> {
	return readFile(path, "utf8").then(
		(value) => value.trim(),
		() => "",
	);
}
