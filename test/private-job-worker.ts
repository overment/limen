import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { execOf } from "../host/exec.ts";
import type { MountedCopy } from "../host/mounted-copy.ts";
import { type Job, preparePrivateJob } from "../host/private-preparation.ts";

export type WorkerFixture = {
	readonly mode: "copy" | "probe" | "complete";
	readonly copy: Omit<MountedCopy, "git">;
	readonly stop: Int32Array;
	readonly deadline: number;
};

const port = parentPort;
assert.ok(port);
const { copy, stop, deadline, mode }: WorkerFixture = workerData;
const currentKey = () => hash("sha256", readFileSync(join(copy.checkout, "site/manifest")));
const file = join(copy.checkout, "packages/large");
const controller = new AbortController();
const cancel = () => controller.abort();
port.once("message", cancel);
let paused = false;
let reaped = false;
let checks = 0;

function cancelled() {
	if (mode !== "probe" && !paused && existsSync(file) && statSync(file).size > 0) {
		paused = true;
		port?.postMessage({ phase: "copy", bytes: statSync(file).size });
		assert.notEqual(Atomics.wait(stop, 0, 0, 15_000), "timed-out");
	}
	return Atomics.load(stop, 0) === 1;
}

async function waitForChild(signal: AbortSignal) {
	const program = 'process.stdin.resume(); process.stdout.write("waiting")';
	const child = spawn(process.execPath, ["-e", program], {
		cwd: copy.checkout,
		env: {},
		stdio: ["pipe", "pipe", "ignore"],
	});
	const closed = once(child, "close");
	const stopChild = () => child.kill("SIGKILL");
	try {
		signal.addEventListener("abort", stopChild, { once: true });
		signal.throwIfAborted();
		const [message] = await Promise.race([once(child.stdout, "data"), closed]);
		assert.ok(Buffer.isBuffer(message) && message.toString() === "waiting");
		port?.postMessage({ phase: "probe" });
		assert.deepEqual(await closed, [null, "SIGKILL"]);
		assert.ok(existsSync(file));
		reaped = true;
	} finally {
		signal.removeEventListener("abort", stopChild);
		child.stdin.end();
		await closed;
	}
}

const run: Job["run"] = async (step, signal) => {
	assert.equal(step, "check");
	checks++;
	if (!existsSync(file)) {
		return "missing";
	}
	if (mode === "probe") {
		await waitForChild(signal);
	}
	return "ok";
};

const status = await preparePrivateJob(
	{ access: "prepare", currentKey, run },
	{ ...copy, git: execOf("git") },
	{ signal: controller.signal, cancelled, deadline },
);
port.removeListener("message", cancel);
port.postMessage({ status, reaped, checks });
port.close();
