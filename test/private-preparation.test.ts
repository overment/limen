import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dependencyKey } from "../host/private-inventory.ts";
import { type Job, preparePrivateJob } from "../host/private-preparation.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

function fixture() {
	const calls: string[] = [];
	let present = false;
	const job: Job = {
		access: "prepare",
		currentKey: () => "stable",
		run: async (step) => {
			calls.push(step);
			if (step === "prepare") {
				present = true;
			}
			return present ? "ok" : "missing";
		},
	};
	return { job, calls };
}

test("manifest, lock, workspace membership and runtime matter; unrelated source and input order do not", () => {
	const root = realpathSync(tempFolderOfATest("private-key-"));
	const inputs = ["package.json", "package-lock.json", "site/package.json"];
	mkdirSync(join(root, "site"));
	for (const name of inputs) {
		writeFileSync(join(root, name), "{}");
	}
	const key = dependencyKey(root, inputs, "test-node24");
	writeFileSync(join(root, "index.ts"), "source");
	assert.equal(dependencyKey(root, inputs.toReversed(), "test-node24"), key);
	assert.notEqual(dependencyKey(root, inputs, "test-node25"), key);
	assert.notEqual(dependencyKey(root, inputs.slice(0, 2), "test-node24"), key);
	for (const name of inputs) {
		writeFileSync(join(root, name), "changed");
		assert.notEqual(dependencyKey(root, inputs, "test-node24"), key);
		writeFileSync(join(root, name), "{}");
	}
	symlinkSync("site", join(root, "alias"));
	for (const paths of [[], ["../package.json"], ["missing"], ["alias/package.json"], ["site", "site/package.json"]]) {
		assert.throws(() => dependencyKey(root, paths, "test-node24"));
	}
});

test("both jobs prepare on a miss, check the result once and reuse working dependencies without setup", async () => {
	const a = fixture();
	const b = fixture();
	assert.deepEqual(await Promise.all([preparePrivateJob(a.job), preparePrivateJob(b.job)]), ["ready", "ready"]);
	assert.deepEqual(a.calls, ["check", "prepare", "check"]);
	assert.deepEqual(b.calls, a.calls);
	assert.equal(await preparePrivateJob({ ...a.job, access: "read-only" }), "ready");
	assert.deepEqual(a.calls, ["check", "prepare", "check", "check"]);
});

test("no setup without access, known inputs and an explicit miss", async () => {
	const { job, calls } = fixture();
	assert.equal(await preparePrivateJob({ ...job, currentKey: () => undefined }), "unqualified");
	assert.deepEqual(calls, []);
	assert.equal(await preparePrivateJob({ ...job, access: "read-only" }), "not-permitted");
	assert.deepEqual(calls, ["check"]);
	for (const problem of ["unknown", "timeout", "failed"] as const) {
		const steps: string[] = [];
		const run: Job["run"] = async (step) => {
			steps.push(step);
			return problem;
		};
		assert.equal(await preparePrivateJob({ ...job, run }), problem);
		assert.deepEqual(steps, ["check"]);
	}
	const run: Job["run"] = async (step) => (step === "check" ? "missing" : "ok");
	assert.equal(await preparePrivateJob({ ...job, run }), "missing");
});

test("a changed input or withdrawn access interrupts preparation, including after the final check", async () => {
	for (const after of [1, 2, 3]) {
		for (const next of [undefined, "new"]) {
			const { job, calls } = fixture();
			const currentKey = () => (calls.length >= after ? next : job.currentKey());
			assert.equal(await preparePrivateJob({ ...job, currentKey }), "changed");
			assert.equal(calls.length, after);
		}
	}
});

test("switching to read-only during setup cannot release a ready result", async () => {
	const { job, calls } = fixture();
	const result = await preparePrivateJob({
		...job,
		get access() {
			return calls.includes("prepare") ? "read-only" : "prepare";
		},
	});
	assert.equal(result, "changed");
	assert.deepEqual(calls, ["check", "prepare"]);
});

test("the job includes queue time and never extends the original deadline", async (t) => {
	const { job, calls } = fixture();
	const controller = new AbortController();
	const control = { deadline: performance.now() - 1, signal: controller.signal, cancelled: () => false };
	assert.equal(await preparePrivateJob(job, undefined, control), "timeout");
	assert.equal(await preparePrivateJob(job, undefined, { ...control, deadline: Number.NaN }), "unknown");
	assert.deepEqual(calls, []);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const run: Job["run"] = (_step, signal) =>
		new Promise((resolve) => {
			signal.addEventListener("abort", () => resolve("ok"), { once: true });
		});
	const pending = preparePrivateJob({ ...job, run }, undefined, { ...control, deadline: performance.now() + 60_000 });
	t.mock.timers.tick(30_000);
	assert.equal(await pending, "timeout");
});

test("elapsed time stops the next step even when the deadline timer has not run", async (t) => {
	let elapsed = 0;
	t.mock.method(performance, "now", () => elapsed);
	for (const slow of ["inputs", "probe", "preparation", "in time"]) {
		elapsed = 0;
		const { job, calls } = fixture();
		let aborted = false;
		const result = await preparePrivateJob({
			...job,
			currentKey: () => {
				if (slow === "inputs" && calls.length === 1) {
					elapsed = 30_000;
				}
				return job.currentKey();
			},
			run: async (action, signal) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				if (slow === "probe" || (slow === "preparation" && action === "prepare")) {
					elapsed = 30_000;
				} else if (slow === "in time") {
					elapsed = 29_999;
				}
				return job.run(action, signal);
			},
		});
		const timely = slow === "in time";
		assert.equal(result, timely ? "ready" : "timeout", slow);
		const expected = slow === "preparation" ? ["check", "prepare"] : ["check"];
		assert.deepEqual(calls, timely ? ["check", "prepare", "check"] : expected, slow);
		assert.equal(aborted, !timely, slow);
	}
});

test("a failed check just before the deadline is still a failure; a late rejection signals the adapter", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now++);
	const { job } = fixture();
	const control = { deadline: 30_000, signal: new AbortController().signal, cancelled: () => false };
	for (const end of [29_999, 30_000]) {
		for (const supervision of [undefined, control]) {
			now = 0;
			const run: Job["run"] = async () => {
				now = end;
				return "failed";
			};
			assert.equal(
				await preparePrivateJob({ ...job, run }, undefined, supervision),
				end < 30_000 ? "failed" : "timeout",
			);
		}
		now = 0;
		let aborted = false;
		const result = await preparePrivateJob({
			...job,
			run: async (_step, signal) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				now = end;
				throw Error("probe failed");
			},
		});
		assert.equal(result, end < 30_000 ? "unknown" : "timeout");
		assert.equal(aborted, end >= 30_000);
	}
});
