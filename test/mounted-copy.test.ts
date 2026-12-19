import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { type Call, execOf } from "../host/exec.ts";
import { mountedFingerprint } from "../host/linked-layout.ts";
import { type MountedCopy, stageMountedCopy } from "../host/mounted-copy.ts";
import { type Job, preparePrivateJob } from "../host/private-preparation.ts";
import type { WorkerFixture } from "./private-job-worker.ts";
import { IDENTITY } from "./repository-templates.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const mounts = {
	outputs: ["packages", "site/packages"],
	workspaceLinks: [{ path: "packages/site", target: "site" }],
};

function sample() {
	const root = realpathSync(tempFolderOfATest("private-outputs-"));
	const source = join(root, "seed");
	const checkout = join(root, "job");
	const site = join(checkout, "site");
	const manifest = join(site, "manifest");
	const outputs = mounts.outputs.map((output) => join(checkout, output));
	const command = (...argv: string[]) =>
		execFileSync("git", [...IDENTITY, ...argv], { cwd: checkout, stdio: "ignore" });
	mkdirSync(site, { recursive: true });
	writeFileSync(manifest, "tracked");
	command("init", "-q");
	command("add", "site/manifest");
	command("commit", "-qm", "base");
	mkdirSync(join(source, "packages"), { recursive: true });
	mkdirSync(join(source, "site/packages"), { recursive: true });
	writeFileSync(join(source, "packages/tool"), "fresh");
	symlinkSync("../site", join(source, "packages/site"));
	symlinkSync("../../packages/tool", join(source, "site/packages/tool"));
	const fingerprint = mountedFingerprint(source, mounts);
	const copy: MountedCopy = {
		checkout,
		git: execOf("git"),
		layout: "mounted-v1",
		source,
		mounts,
		key: "k",
		fingerprint,
	};
	const stage = () => stageMountedCopy(copy, () => undefined);
	return { root, checkout, source, site, manifest, outputs, command, copy, stage };
}

function jobFor({ copy, manifest, checkout }: ReturnType<typeof sample>) {
	const currentKey = () => hash("sha256", readFileSync(manifest));
	const key = currentKey();
	const calls: string[] = [];
	const run: Job["run"] = async (step) => {
		calls.push(step);
		if (!existsSync(join(checkout, "packages"))) {
			return "missing";
		}
		assert.equal(readFileSync(join(checkout, "packages/site/manifest"), "utf8"), "tracked");
		assert.equal(readFileSync(join(checkout, "site/packages/tool"), "utf8"), "fresh");
		return "ok";
	};
	return { request: { ...copy, key }, job: { access: "prepare", currentKey, run } as const, calls };
}

test("one mounted job checks both roots before release and keeps the tracked workspace in place", async () => {
	const data = sample();
	const { job, request, calls } = jobFor(data);
	assert.equal(await preparePrivateJob({ ...job, access: "read-only" }, request), "not-permitted");
	assert.equal(await preparePrivateJob(job, [request, request]), "unqualified");
	assert.ok(data.outputs.every((path) => !existsSync(path)));
	assert.equal(await preparePrivateJob(job, request), "ready");
	assert.deepEqual(calls, ["check", "check", "check"]);
	writeFileSync(join(data.site, "packages/tool"), "changed");
	assert.equal(readFileSync(join(data.source, "packages/tool"), "utf8"), "fresh");
	assert.equal(readFileSync(data.manifest, "utf8"), "tracked");
	assert.equal(await preparePrivateJob(job, request), "unknown");
	assert.equal(calls.length, 3);
});

test("a post-probe change to a dependency input discards every output, never the tracked parent", async () => {
	const data = sample();
	const { job, request } = jobFor(data);
	const run: Job["run"] = async (...args) => {
		const verdict = await job.run(...args);
		if (verdict === "ok") {
			writeFileSync(data.manifest, "new");
		}
		return verdict;
	};
	assert.equal(await preparePrivateJob({ ...job, run }, request), "changed");
	assert.ok(data.outputs.every((path) => !existsSync(path)));
	assert.equal(readFileSync(data.manifest, "utf8"), "new");
});

async function inWorker(mode: WorkerFixture["mode"]) {
	const data = sample();
	const size = 1024 * 1024;
	writeFileSync(join(data.source, "packages/large"), Buffer.alloc(size, 23));
	const fingerprint = mountedFingerprint(data.source, mounts);
	const { request } = jobFor({ ...data, copy: { ...data.copy, fingerprint } });
	const { git: _git, ...copy } = request;
	const stop = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	const workerData: WorkerFixture = { mode, copy, stop, deadline: performance.now() + 30_000 };
	const worker = new Worker(new URL("./private-job-worker.ts", import.meta.url), {
		workerData,
		execArgv: [],
		env: { HOME: data.root, PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" },
	});
	const messages: unknown[] = [];
	worker.on("message", (message: unknown) => {
		messages.push(message);
		if (messages.length === 1) {
			Atomics.store(stop, 0, mode === "complete" ? 2 : 1);
			Atomics.notify(stop, 0);
			if (mode === "probe") {
				worker.postMessage("stop");
			}
		}
	});
	try {
		assert.deepEqual(await once(worker, "exit"), [0]);
	} finally {
		await worker.terminate();
	}
	const success = mode === "complete";
	const phase = mode === "probe" ? { phase: "probe" } : { phase: "copy", bytes: 256 * 1024 };
	const status = success ? "ready" : "cancelled";
	assert.deepEqual(messages, [phase, { status, reaped: mode === "probe", checks: mode === "copy" ? 1 : 2 }]);
	assert.ok(data.outputs.every((path) => existsSync(path) === success));
	assert.equal(mountedFingerprint(data.source, mounts), fingerprint);
	assert.equal(readFileSync(data.manifest, "utf8"), "tracked");
}

test("a parent can interrupt a worker mid-file or reap a blocked probe before cleanup", async () => {
	await inWorker("copy");
	await inWorker("probe");
	await inWorker("complete");
});

test("a supervisor stop during a transfer discards both roots without another check", async () => {
	const data = sample();
	const { job, request, calls } = jobFor(data);
	const stop = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	const cancelled = () => {
		if (existsSync(join(data.checkout, "packages/tool"))) {
			Atomics.store(stop, 0, 1);
		}
		return Atomics.load(stop, 0) !== 0;
	};
	const control = { cancelled, signal: new AbortController().signal, deadline: performance.now() + 30_000 };
	assert.equal(await preparePrivateJob(job, request, control), "cancelled");
	assert.equal(Atomics.load(stop, 0), 1);
	assert.deepEqual(calls, ["check"]);
	assert.ok(data.outputs.every((path) => !existsSync(path)));
});

test("a supervised stop waits for a checking process to settle before discarding its outputs", async () => {
	const data = sample();
	const { job, request } = jobFor(data);
	const controller = new AbortController();
	const control = { signal: controller.signal, cancelled: () => false, deadline: performance.now() + 30_000 };
	const started = Promise.withResolvers<AbortSignal>();
	const ended = Promise.withResolvers<void>();
	const run: Job["run"] = async (...args) => {
		const result = await job.run(...args);
		if (result === "ok") {
			started.resolve(args[1]);
			await ended.promise;
		}
		return result;
	};
	const pending = preparePrivateJob({ ...job, run }, request, control);
	const signal = await started.promise;
	controller.abort();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.ok(signal.aborted);
	assert.ok(data.outputs.every((path) => existsSync(path)));
	ended.resolve();
	assert.equal(await pending, "cancelled");
	assert.ok(data.outputs.every((path) => !existsSync(path)));
});

test("the final verification cannot publish a copy after a grant change", async () => {
	const data = sample();
	const { job, request, calls } = jobFor(data);
	let revoked = false;
	const currentKey = () => (revoked ? undefined : job.currentKey());
	const copy: MountedCopy = {
		...request,
		git: (call) => {
			if (calls.length === 2) {
				revoked = true;
			}
			return request.git(call);
		},
	};
	assert.equal(await preparePrivateJob({ ...job, currentKey }, copy), "changed");
	assert.ok(revoked);
	assert.ok(data.outputs.every((path) => !existsSync(path)));
});

test("a HEAD inventory that consumes the deadline prevents the index inventory", async (t) => {
	const data = sample();
	const { job, request, calls } = jobFor(data);
	let elapsed = 0;
	t.mock.method(performance, "now", () => elapsed);
	const git = t.mock.fn((call: Call) => {
		const answer = request.git(call);
		elapsed = 30_000;
		return answer;
	});
	assert.equal(await preparePrivateJob(job, { ...request, git }), "timeout");
	assert.equal(git.mock.callCount(), 1);
	assert.equal(git.mock.calls[0]?.arguments[0].argv[1], "ls-tree");
	assert.deepEqual(calls, []);
});

test("links can fill one mounted output but the whole seed needs a regular file", () => {
	const { source } = sample();
	const tool = join(source, "packages/tool");
	rmSync(tool);
	mkdirSync(tool);
	assert.throws(() => mountedFingerprint(source, mounts), /Expected files/);
});

test("a missing output tracked only by the index or only by HEAD blocks all writes", () => {
	const { command, site, outputs, stage } = sample();
	const file = join(site, "packages");
	writeFileSync(file, "tracked");
	command("add", "site/packages");
	rmSync(file);
	assert.throws(stage, /Tracked private destination/);
	command("commit", "-qm", "tracked");
	command("rm", "--cached", "site/packages");
	assert.throws(stage, /Tracked private destination/);
	assert.ok(outputs.every((path) => !existsSync(path)));
});

test("an aliased destination or linked parent cannot redirect the transfer", () => {
	const { root, site, checkout, outputs, stage } = sample();
	const other = join(root, "moved");
	const alias = join(site, "PACKAGES");
	mkdirSync(alias);
	assert.throws(stage);
	rmSync(alias, { recursive: true });
	renameSync(site, other);
	symlinkSync(other, join(checkout, "site"));
	assert.throws(stage);
	assert.ok(outputs.every((path) => !existsSync(path)));
});

test("a replacement after staging is not ours to remove; the independent output is still discarded", () => {
	const { site, root, checkout, stage } = sample();
	const staged = stage();
	const dir = join(site, "packages");
	renameSync(dir, join(root, "saved"));
	mkdirSync(dir);
	writeFileSync(join(dir, "mine"), "replacement");
	assert.throws(staged.verify);
	assert.throws(staged.discard, /cleanup/);
	assert.equal(readFileSync(join(dir, "mine"), "utf8"), "replacement");
	assert.equal(existsSync(join(checkout, "packages")), false);
});
