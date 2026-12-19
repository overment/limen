import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { execOf, succeeded } from "../host/exec.ts";
import { linkedFingerprint } from "../host/linked-layout.ts";
import { waitForTheLockOfTheLocalCopy } from "../host/lock-file.ts";
import { type PrivateCopy, stagePrivateCopy } from "../host/private-copy.ts";
import { dependencyKey, privateFolder, privateInventory } from "../host/private-inventory.ts";
import { type Job, preparePrivateJob } from "../host/private-preparation.ts";
import { copyOfRemoteWithFirstCommit } from "./repository-templates.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const git = execOf("git");
const patch = "@ink.patch";
const member = "sheets/@ink/item";
const bytes = Buffer.from([255, 0, 3]);
const file = "@ink/tool";

async function fixture(extraFile = false) {
	const root = realpathSync(tempFolderOfATest("private-copy-"));
	const remote = join(root, "remote.git");
	copyOfRemoteWithFirstCommit(remote);
	const source = join(root, "seed");
	const stage = join(root, "inputs");
	mkdirSync(join(stage, "sheets/@ink"), { recursive: true });
	for (const name of [patch, member]) {
		writeFileSync(join(stage, name), bytes);
	}
	const currentKey = () => privateInventory(stage).fingerprint;
	const key = currentKey();
	const seedFile = join(source, file);
	const result = await preparePrivateJob({
		access: "prepare",
		currentKey,
		run: async (action) => {
			if (action === "prepare") {
				mkdirSync(join(source, "@ink"), { recursive: true });
				writeFileSync(seedFile, bytes);
				chmodSync(seedFile, 0o755);
				utimesSync(seedFile, 1234567890, 1234567890);
			}
			return existsSync(seedFile) && readFileSync(seedFile).equals(bytes) ? "ok" : "missing";
		},
	});
	assert.equal(result, "ready");
	if (extraFile) {
		writeFileSync(join(source, "other"), bytes);
	}
	const { fingerprint } = privateInventory(source);
	function target(role: string) {
		const checkout = join(root, role);
		succeeded(git({ argv: ["clone", "--quiet", "--no-hardlinks", remote, checkout] }), "private clone");
		const copy: PrivateCopy = { git, checkout, source, output: "prepared", key, fingerprint };
		const destination = join(checkout, copy.output);
		const tool = join(destination, file);
		const calls: string[] = [];
		const job: Job = {
			access: "prepare",
			currentKey,
			run: async (step) => {
				calls.push(step);
				if (!existsSync(tool)) {
					return "missing";
				}
				return readFileSync(tool).equals(bytes) ? "ok" : "failed";
			},
		};
		return { checkout, copy, destination, tool, calls, job };
	}
	return { root, source, stage, seedFile, target };
}

test("an attested linked layout stages independent, writable trees and never follows a link to copy it", async () => {
	const { source, target, seedFile } = await fixture();
	const builder = target("builder");
	const reviewer = target("reviewer");
	mkdirSync(join(source, ".bin"));
	symlinkSync("../@ink/tool", join(source, ".bin/ink"));
	symlinkSync("@ink", join(source, "alias"));
	const large = Buffer.alloc(3 * 1024 * 1024, 17);
	for (let i = 0; i < 260; i++) {
		writeFileSync(join(source, `piece+${i}`), i < 3 ? large : bytes);
	}
	assert.throws(() => privateInventory(source));
	const fingerprint = linkedFingerprint(source);
	function request({ job, copy }: typeof builder) {
		return preparePrivateJob(job, { ...copy, layout: "linked-v1", fingerprint });
	}
	assert.equal(await request(builder), "ready");
	assert.equal(await request(reviewer), "ready");
	for (const { destination, tool } of [builder, reviewer]) {
		assert.equal(linkedFingerprint(destination), fingerprint);
		assert.equal(fs.readlinkSync(join(destination, ".bin/ink")), "../@ink/tool");
		assert.equal(realpathSync(join(destination, "alias/tool")), tool);
		assert.notEqual(lstatSync(seedFile).ino, lstatSync(tool).ino);
	}
	writeFileSync(join(builder.destination, ".bin/ink"), "builder");
	assert.deepEqual(readFileSync(reviewer.tool), bytes);
	assert.deepEqual(readFileSync(seedFile), bytes);
	const stale = target("stale");
	writeFileSync(join(source, "piece+0"), "new");
	assert.notEqual(await request(stale), "ready");
	assert.equal(existsSync(stale.destination), false);
});

test("linked staging refuses partial transfers and verifies links again after a job check", async () => {
	const { source, target } = await fixture();
	const link = join(source, "alias");
	symlinkSync("@ink/tool", link);
	writeFileSync(join(source, "large"), Buffer.alloc(1024 * 1024));
	const fingerprint = linkedFingerprint(source);
	const { copy, destination, job } = target("interrupted");
	const requested = { ...copy, layout: "linked-v1", fingerprint } as const;
	const partial = join(destination, "large");
	const interrupt = () => {
		if (existsSync(partial) && lstatSync(partial).size > 0) {
			assert.ok(lstatSync(partial).size < 1024 * 1024);
			assert.equal(existsSync(join(destination, "alias")), false);
			throw Error("deadline");
		}
	};
	assert.throws(() => stagePrivateCopy(requested, interrupt), /deadline/);
	assert.equal(existsSync(destination), false);
	const changed = target("changed-link");

	const run: Job["run"] = async (...args) => {
		const result = await changed.job.run(...args);
		if (result === "ok") {
			const alias = join(changed.destination, "alias");
			unlinkSync(alias);
			symlinkSync("large", alias);
		}
		return result;
	};
	const request = { ...changed.copy, layout: "linked-v1", fingerprint } as const;
	assert.equal(await preparePrivateJob({ ...job, run }, request), "unknown");
	assert.equal(existsSync(changed.destination), false);
	assert.equal(linkedFingerprint(source), fingerprint);
});

async function twoCopies() {
	const { root, target } = await fixture();
	const { copy, job, tool, destination, checkout } = target("two");
	const source = join(root, "paper-seed");
	mkdirSync(source);
	writeFileSync(join(source, "leaf"), "fresh");
	const { fingerprint } = privateInventory(source);
	const second = { ...copy, fingerprint, source, output: "paper" };
	const output = join(checkout, second.output);
	const leaf = join(output, "leaf");
	const calls: string[] = [];
	const run: Job["run"] = async (step) => {
		calls.push(step);
		if (!existsSync(tool) || !existsSync(leaf)) {
			return "missing";
		}
		return readFileSync(tool).equals(bytes) && readFileSync(leaf, "utf8") === "fresh" ? "ok" : "failed";
	};
	const empty = () => {
		assert.equal(existsSync(destination), false);
		assert.equal(existsSync(output), false);
		assert.equal(readFileSync(join(checkout, "README.md"), "utf8"), "# alpha\n");
	};
	return { job: { ...job, run }, copy, second, calls, empty, tool, leaf, output, destination, root };
}

test("private copies share the job key and one check for all outputs, independent of order", async () => {
	const { job, copy, second, calls, empty, tool, leaf } = await twoCopies();
	for (const requests of [
		[],
		[copy, copy],
		[copy, second, second],
		[copy, { ...second, key: "different" }],
		[copy, { ...second, checkout: second.source }],
		[copy, { ...second, output: copy.output.toUpperCase() }],
	]) {
		assert.equal(await preparePrivateJob(job, requests), "unqualified");
		empty();
	}
	assert.deepEqual(calls, []);
	const copies = [second, copy];
	assert.equal(await preparePrivateJob({ ...job, access: "read-only" }, copies), "not-permitted");
	assert.equal(await preparePrivateJob(job, [copy]), "missing");
	assert.equal(await preparePrivateJob(job, [copy, { ...second, fingerprint: "different" }]), "unknown");
	empty();
	calls.length = 0;
	assert.equal(await preparePrivateJob(job, copies), "ready");
	assert.deepEqual(calls, ["check", "check"]);
	assert.deepEqual(readFileSync(tool), bytes);
	assert.equal(readFileSync(leaf, "utf8"), "fresh");
});

test("revoking access during a positive initial probe returns changed", async () => {
	const { target } = await fixture();
	const { job, copy, calls, destination } = target("revoked");
	const currentKey = () => (calls.length ? undefined : job.currentKey());
	const run: Job["run"] = async (step) => {
		calls.push(step);
		return "ok";
	};
	assert.equal(await preparePrivateJob({ ...job, currentKey, run }, copy), "changed");
	assert.deepEqual(calls, ["check"]);
	assert.equal(existsSync(destination), false);
});

test("16 private copies can be staged together but 17 are refused before observation", async (t) => {
	const { target } = await fixture();
	const { job, copy, checkout } = target("limit");
	const names = Array.from({ length: 16 }, (_, index) => `ink-${index}`);
	const copies = names.map((output) => ({ ...copy, output }));
	const currentKey = t.mock.fn(job.currentKey);
	const run: Job["run"] = async (step) => {
		assert.equal(step, "check");
		return names.every((name) => existsSync(join(checkout, name, file))) ? "ok" : "missing";
	};
	const request = { ...job, currentKey, run };
	assert.equal(await preparePrivateJob(request, [...copies, copy]), "unqualified");
	assert.equal(currentKey.mock.callCount(), 0);
	assert.equal(await preparePrivateJob(request, copies), "ready");
	for (const name of names) {
		assert.deepEqual(readFileSync(join(checkout, name, file)), bytes);
	}
});

test("a second copy cannot survive revocation, deadline expiry, seed drift or failure of either output", async (t) => {
	let elapsed = 0;
	t.mock.method(performance, "now", () => elapsed);
	const faults = {
		grant: "changed",
		deadline: "timeout",
		seed: "unknown",
		first: "unknown",
		failed: "failed",
		"false-hit": "unqualified",
	};
	for (const [fault, expected] of Object.entries(faults)) {
		const { job, copy, second, calls, empty, tool } = await twoCopies();
		const currentKey = () => (fault === "grant" && existsSync(tool) ? undefined : job.currentKey());
		const run: Job["run"] = async (...args) => {
			const result = await job.run(...args);
			if (fault === "false-hit") {
				return "ok";
			}
			if (calls.length === 1) {
				return result;
			}
			if (fault === "deadline") {
				elapsed += 30_000;
			}
			if (fault === "seed") {
				writeFileSync(join(second.source, "leaf"), "changed");
			}
			if (fault === "first") {
				writeFileSync(tool, "changed");
			}
			return fault === "failed" ? "failed" : result;
		};
		const result = await preparePrivateJob({ ...job, currentKey, run }, [copy, second]);
		assert.equal(result, expected, fault);
		assert.equal(calls.length, fault === "grant" || fault === "false-hit" ? 1 : 2);
		assert.ok(calls.every((call) => call === "check"));
		empty();
	}
});

test("an unowned second destination is retained without preventing rollback of the first copy", async () => {
	const { job, copy, second, calls, output, destination, root } = await twoCopies();
	const run: Job["run"] = async (...args) => {
		const result = await job.run(...args);
		if (calls.length === 2) {
			renameSync(output, join(root, "previous"));
			mkdirSync(output);
			writeFileSync(join(output, "other"), "retain");
			return "failed";
		}
		return result;
	};
	assert.equal(await preparePrivateJob({ ...job, run }, [copy, second]), "failed");
	assert.equal(existsSync(destination), false);
	assert.equal(readFileSync(join(output, "other"), "utf8"), "retain");
});

test("two builders and a reviewer verify isolated copies concurrently; a fourth sees the clean seed", async () => {
	const { seedFile, target } = await fixture();
	const roles = ["builder-a", "builder-b", "reviewer"];
	const jobs = roles.map(target);
	const verified = Promise.withResolvers<void>();
	let count = 0;
	const results = await Promise.all(
		jobs.map(({ job, copy }) =>
			preparePrivateJob(
				{
					...job,
					run: async (...args) => {
						const outcome = await job.run(...args);
						if (outcome === "ok") {
							if (++count === jobs.length) {
								verified.resolve();
							}
							await verified.promise;
						}
						return outcome;
					},
				},
				copy,
			),
		),
	);
	assert.deepEqual(results, ["ready", "ready", "ready"]);
	const files = [seedFile, ...jobs.map((job) => job.tool)];
	assert.equal(new Set(files.map((path) => lstatSync(path).ino)).size, 4);
	for (const { tool, calls, checkout } of jobs) {
		assert.deepEqual(calls, ["check", "check"]);
		assert.equal(lstatSync(tool).mode & 0o777, 0o755);
		assert.equal(lstatSync(tool).mtimeMs, 1234567890000);
		assert.equal(readFileSync(join(checkout, "README.md"), "utf8"), "# alpha\n");
	}
	await Promise.all(
		jobs.map(async ({ tool }, i) => {
			await fs.promises.unlink(tool);
			await fs.promises.writeFile(tool, String(roles[i]));
		}),
	);
	assert.deepEqual(
		jobs.map(({ tool }) => readFileSync(tool, "utf8")),
		roles,
	);
	assert.deepEqual(readFileSync(seedFile), bytes);
	const fresh = target("fresh");
	assert.equal(await preparePrivateJob(fresh.job, fresh.copy), "ready");
	assert.deepEqual(readFileSync(fresh.tool), bytes);
});

test("no installation fallback on a denied, stale or unverified copy", async () => {
	const { target, stage, seedFile, root } = await fixture();
	const { job, copy, calls, destination } = target("denied");
	assert.equal(await preparePrivateJob({ ...job, access: "read-only" }, copy), "not-permitted");
	assert.equal(await preparePrivateJob({ ...job, currentKey: () => undefined }, copy), "unqualified");
	assert.equal(await preparePrivateJob(job, { ...copy, key: "wrong" }), "unqualified");
	assert.equal(await preparePrivateJob(job, { ...copy, fingerprint: "wrong" }), "unknown");
	linkSync(seedFile, join(root, "outside"));
	assert.equal(await preparePrivateJob(job, copy), "unknown");
	rmSync(join(root, "outside"));
	writeFileSync(join(copy.source, "extra"), "unexpected");
	assert.equal(await preparePrivateJob(job, copy), "unknown");
	writeFileSync(join(stage, patch), Buffer.from([254, 0, 3]));
	assert.equal(await preparePrivateJob(job, copy), "unqualified");
	assert.equal(existsSync(destination), false);
	assert.ok(calls.every((call) => call === "check"));
});

test("even a valid relative link inside the seed refuses the entire copy without installation", async () => {
	const { source, seedFile, target } = await fixture();
	const { job, copy, calls, destination } = target("linked");
	const alias = join(source, "@ink/alias");
	symlinkSync("tool", alias);
	assert.equal(realpathSync(alias), seedFile);
	assert.throws(() => privateInventory(source), /single-link/);
	assert.equal(await preparePrivateJob(job, copy), "unknown");
	assert.deepEqual(calls, ["check"]);
	assert.equal(existsSync(destination), false);
	assert.deepEqual(readFileSync(seedFile), bytes);
});

test("Git paths missing from disk, aliases, metadata, existing paths and escapes stay untouched", async () => {
	const { target, source } = await fixture();
	const { job, copy, checkout, destination } = target("tracked");
	succeeded(git({ cwd: checkout, argv: ["rm", "--quiet", "README.md"] }), "remove tracked file");
	for (const output of ["readme.MD", ".Git", "../other", "path/child"]) {
		assert.equal(await preparePrivateJob(job, { ...copy, output }), "unknown");
		assert.equal(existsSync(join(checkout, output)) && output !== ".Git", false);
	}
	mkdirSync(destination);
	writeFileSync(join(destination, "tracked"), "saved");
	succeeded(git({ cwd: checkout, argv: ["add", "prepared/tracked"] }), "track");
	rmSync(destination, { recursive: true });
	assert.equal(await preparePrivateJob(job, copy), "unknown");
	assert.equal(existsSync(destination), false);
	const other = target("occupied");
	const alias = join(other.checkout, "PREPARED");
	writeFileSync(alias, "existing");
	assert.equal(await preparePrivateJob(other.job, other.copy), "unknown");
	assert.equal(readFileSync(alias, "utf8"), "existing");
	rmSync(alias);
	symlinkSync(source, other.destination);
	assert.notEqual(await preparePrivateJob(other.job, other.copy), "ready");
	assert.ok(lstatSync(other.destination).isSymbolicLink());
	assert.deepEqual(other.calls, []);
	unlinkSync(other.destination);
	assert.ok(lstatSync(source).isDirectory());
	const changed: Job = {
		...other.job,
		run: async () => {
			writeFileSync(other.destination, "new");
			return "missing";
		},
	};
	assert.equal(await preparePrivateJob(changed, other.copy), "unknown");
	assert.equal(readFileSync(other.destination, "utf8"), "new");
});

test("a failed check, a changed stage or changed inputs roll back only the new output", async () => {
	const { target, stage } = await fixture();
	const { job, copy, tool, destination } = target("rollback");
	for (const change of ["failed", "extra", "interrupted", "inputs"]) {
		const result = await preparePrivateJob(
			{
				...job,
				run: async () => {
					if (!existsSync(tool)) {
						return "missing";
					}
					if (change === "failed") {
						return "failed";
					}
					if (change === "interrupted") {
						throw Error("Interrupted");
					}
					writeFileSync(join(change === "extra" ? destination : stage, "extra"), "x");
					return "ok";
				},
			},
			copy,
		);
		if (change === "failed") {
			assert.equal(result, "failed");
		}
		assert.notEqual(result, "ready");
		assert.equal(existsSync(destination), false);
	}
});

test("a timestamp-only change to the seed or output fails final verification", async () => {
	const { target, seedFile } = await fixture();
	for (const part of ["output", "seed"]) {
		const { job, copy, destination, tool } = target(`timestamp-${part}`);
		const run: Job["run"] = async (...args) => {
			const result = await job.run(...args);
			if (result === "ok") {
				utimesSync(part === "seed" ? seedFile : tool, 1234567891, 1234567891);
			}
			return result;
		};
		assert.equal(await preparePrivateJob({ ...job, run }, copy), "unknown");
		assert.equal(existsSync(destination), false);
	}
});

test("the final probe cannot recycle the held output inode; cleanup leaves the replacement and closes the handle", async (t) => {
	const { target } = await fixture();
	const { job, copy, destination } = target("reused");
	const open = fs.openSync;
	const handles: number[] = [];
	t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
		const fd = open(...args);
		if (args[0] === destination) {
			handles.push(fd);
		}
		return fd;
	});
	syncBuiltinESMExports();
	let held = false;
	const run: Job["run"] = async (...args) => {
		const result = await job.run(...args);
		if (result === "ok") {
			const info = lstatSync(destination);
			for (const fd of handles) {
				try {
					held ||= fs.fstatSync(fd).ino === info.ino;
				} catch {}
			}
			rmSync(destination, { recursive: true });
			mkdirSync(destination);
			writeFileSync(join(destination, "other"), "keep");
		}
		return result;
	};
	try {
		assert.equal(await preparePrivateJob({ ...job, run }, copy), "unknown");
		assert.ok(held);
		assert.equal(readFileSync(join(destination, "other"), "utf8"), "keep");
		for (const fd of handles) {
			assert.throws(() => fs.fstatSync(fd), { code: "EBADF" });
		}
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

function discardOwnedFixture(checkout: string, fd: number) {
	const held = fs.fstatSync(fd, { bigint: true });
	const current = privateFolder(checkout);
	if (held.dev !== current.dev || held.ino !== current.ino) {
		return "retain";
	}
	rmSync(checkout, { recursive: true });
	return "discarded";
}

test("a killed copy never supplies a probe on restart, even if its files are complete", async () => {
	const { root, seedFile, target } = await fixture(true);
	const worker = join(import.meta.dirname, "crash-private-copy.ts");
	for (const cut of ["partial", "verified", "replaced"]) {
		const { checkout, job, copy, calls, tool, destination } = target(cut);
		const phase = cut === "partial" ? "partial" : "verified";
		const args = [worker, checkout, copy.source, copy.output, copy.fingerprint, phase, file, "other"];
		const fd = fs.openSync(checkout, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
		try {
			const child = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30000 });
			assert.ifError(child.error);
			assert.equal(child.signal, "SIGKILL", child.stderr);
			assert.equal(child.stdout, phase);
			assert.deepEqual(readFileSync(tool), bytes);
			assert.equal(existsSync(join(destination, "other")), phase === "verified");
			assert.equal(await preparePrivateJob(job, copy), "unknown");
			assert.deepEqual(calls, []);
			assert.deepEqual(readFileSync(tool), bytes);
			assert.equal(readFileSync(join(checkout, "README.md"), "utf8"), "# alpha\n");
			if (cut === "replaced") {
				renameSync(checkout, join(root, "retained"));
				mkdirSync(checkout);
				writeFileSync(join(checkout, "other"), "keep");
				assert.equal(discardOwnedFixture(checkout, fd), "retain");
				assert.equal(readFileSync(join(checkout, "other"), "utf8"), "keep");
				assert.ok(existsSync(join(root, "retained", copy.output, file)));
				continue;
			}
			assert.equal(discardOwnedFixture(checkout, fd), "discarded");
			assert.equal(existsSync(checkout), false);
		} finally {
			fs.closeSync(fd);
		}
		const fresh = target(cut);
		assert.equal(await preparePrivateJob(fresh.job, fresh.copy), "ready");
		assert.deepEqual(readFileSync(fresh.tool), bytes);
		assert.deepEqual(readFileSync(seedFile), bytes);
	}
});

test("the existing local copy lock excludes a cooperating seed writer through the last probe", async () => {
	const { source, seedFile, target } = await fixture();
	const { job, copy, tool, calls } = target("guarded");
	const worker = join(import.meta.dirname, "private-copy-writer.ts");
	const write = () =>
		execFileSync(process.execPath, [worker, source, file], { encoding: "utf8", timeout: 30000 }).trim();
	const lock = waitForTheLockOfTheLocalCopy(source, 0);
	assert.ok(typeof lock !== "string");
	try {
		const run: Job["run"] = async (...args) => {
			assert.equal(write(), "busy");
			return job.run(...args);
		};
		assert.equal(await preparePrivateJob({ ...job, run }, copy), "ready");
		assert.deepEqual(calls, ["check", "check"]);
		assert.deepEqual(readFileSync(seedFile), bytes);
	} finally {
		lock.release();
	}
	assert.equal(write(), "written");
	assert.equal(readFileSync(seedFile, "utf8"), "changed");
	assert.deepEqual(readFileSync(tool), bytes);
	const stale = target("stale");
	assert.equal(await preparePrivateJob(stale.job, stale.copy), "unknown");
	assert.equal(existsSync(stale.destination), false);
});

test("another process changing the seed during the final check invalidates the private copy", async () => {
	const { seedFile, target } = await fixture();
	const { job, copy, destination, calls } = target("changing");
	const run: Job["run"] = async (...args) => {
		const result = await job.run(...args);
		if (result === "ok") {
			const change = "require('node:fs').writeFileSync(process.argv[1], 'changed')";
			execFileSync(process.execPath, ["-e", change, seedFile], { timeout: 30000 });
		}
		return result;
	};
	assert.equal(await preparePrivateJob({ ...job, run }, copy), "unknown");
	assert.deepEqual(calls, ["check", "check"]);
	assert.equal(readFileSync(seedFile, "utf8"), "changed");
	assert.equal(existsSync(destination), false);
	const peer = target("peer");
	assert.equal(await preparePrivateJob(peer.job, peer.copy), "unknown");
	assert.deepEqual(peer.calls, ["check"]);
	assert.equal(existsSync(peer.destination), false);
});

test("denied creation and denied cleanup never return a usable checkout", async (t) => {
	if (process.geteuid?.() === 0) {
		t.skip("root can write through the test's read-only directory mode");
		return;
	}
	const { seedFile, target } = await fixture();
	const { checkout, job, copy, destination, calls, tool } = target("denied-write");
	const original = lstatSync(checkout).mode & 0o777;
	try {
		chmodSync(checkout, 0o500);
		assert.equal(await preparePrivateJob(job, copy), "unknown");
		assert.deepEqual(calls, ["check"]);
		assert.equal(existsSync(destination), false);
	} finally {
		chmodSync(checkout, original);
	}
	const folder = join(destination, "@ink");
	const run: Job["run"] = async (...args) => {
		const result = await job.run(...args);
		if (result === "ok") {
			chmodSync(folder, 0o500);
			return "failed";
		}
		return result;
	};
	try {
		assert.equal(await preparePrivateJob({ ...job, run }, copy), "failed");
		assert.deepEqual(readFileSync(tool), bytes);
		assert.equal(await preparePrivateJob(job, copy), "unknown");
		assert.deepEqual(calls, ["check", "check", "check"]);
		assert.deepEqual(readFileSync(seedFile), bytes);
		assert.equal(readFileSync(join(checkout, "README.md"), "utf8"), "# alpha\n");
	} finally {
		if (existsSync(folder)) {
			chmodSync(folder, 0o700);
		}
	}
});

test("a copy that consumes the deadline is discarded without starting the final probe", async (t) => {
	const { target, seedFile } = await fixture(true);
	const { job, copy, calls, destination, tool } = target("late-copy");
	const written: string[] = [];
	let elapsed = 0;
	t.mock.method(performance, "now", () => elapsed);
	const write = fs.writeFileSync;
	t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
		write(...args);
		written.push(String(args[0]));
		if (args[0] === tool) {
			elapsed = 30_000;
		}
	});
	syncBuiltinESMExports();
	try {
		assert.equal(await preparePrivateJob(job, copy), "timeout");
		assert.deepEqual(written, [tool]);
		assert.deepEqual(calls, ["check"]);
		assert.equal(existsSync(destination), false);
		assert.deepEqual(readFileSync(seedFile), bytes);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

test("disk exhaustion during a write removes the incomplete tree", async (t) => {
	const { target } = await fixture();
	const { job, copy, destination } = target("disk");
	const write = t.mock.method(fs, "writeFileSync", () => {
		throw Object.assign(Error("full"), { code: "ENOSPC" });
	});
	syncBuiltinESMExports();
	try {
		assert.equal(await preparePrivateJob(job, copy), "unknown");
		assert.equal(write.mock.callCount(), 1);
		assert.equal(existsSync(destination), false);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

for (const cleanup of ["allowed", "denied"]) {
	test(`injected ENOSPC on a partial second copy rolls back the first (second cleanup ${cleanup})`, async (t) => {
		const { job, copy, second, calls, leaf, output, destination } = await twoCopies();
		const ink = privateInventory(copy.source);
		const paper = privateInventory(second.source);
		const write = fs.writeFileSync;
		const remove = fs.rmSync;
		const full = Object.assign(Error("full"), { code: "ENOSPC" });
		const denied = Object.assign(Error("denied"), { code: "EACCES" });
		let staged: typeof ink | undefined;
		let partial: string | undefined;
		const writes = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
			const [path, data, options] = args;
			if (path !== leaf || !Buffer.isBuffer(data)) {
				return write(...args);
			}
			staged = privateInventory(destination);
			write(path, data.subarray(0, 2), options);
			partial = readFileSync(leaf, "utf8");
			throw full;
		});
		const removals = t.mock.method(fs, "rmSync", (...args: Parameters<typeof remove>) => {
			if (args[0] === output && cleanup === "denied") {
				throw denied;
			}
			remove(...args);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(await preparePrivateJob(job, [copy, second]), "unknown");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
		assert.deepEqual(staged, ink);
		assert.equal(partial, "fr");
		assert.equal(writes.mock.calls.find((call) => call.arguments[0] === leaf)?.error, full);
		assert.deepEqual(
			removals.mock.calls.map((call) => call.arguments[0]),
			[output, destination],
		);
		assert.equal(removals.mock.calls[0]?.error, cleanup === "denied" ? denied : undefined);
		assert.equal(existsSync(destination), false);
		if (cleanup === "denied") {
			assert.equal(readFileSync(leaf, "utf8"), partial);
			assert.equal(await preparePrivateJob(job, [copy, second]), "unknown");
		} else {
			assert.equal(existsSync(output), false);
		}
		assert.deepEqual(calls, ["check"]);
		assert.equal(readFileSync(join(copy.checkout, "README.md"), "utf8"), "# alpha\n");
		assert.deepEqual(privateInventory(copy.source), ink);
		assert.deepEqual(privateInventory(second.source), paper);
	});
}

test("a timeout cancels verification and rolls back; a replaced destination is never removed", async (t) => {
	const { target, root } = await fixture();
	const { job, copy, destination } = target("timeout");
	const fractionalStart = 3300.3;
	t.mock.method(performance, "now", () => fractionalStart);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const started = Promise.withResolvers<AbortSignal>();
	const result = preparePrivateJob(
		{
			...job,
			run: async (_step, signal) => {
				if (!existsSync(destination)) {
					return "missing";
				}
				started.resolve(signal);
				return new Promise(() => {});
			},
		},
		copy,
	);
	const signal = await started.promise;
	t.mock.timers.tick(30_000);
	assert.ok(signal.aborted);
	assert.equal(await result, "timeout");
	assert.equal(existsSync(destination), false);
	const replaced = await preparePrivateJob(
		{
			...job,
			run: async () => {
				if (!existsSync(destination)) {
					return "missing";
				}
				renameSync(destination, join(root, "moved"));
				mkdirSync(destination);
				writeFileSync(join(destination, "other"), "keep");
				return "ok";
			},
		},
		copy,
	);
	assert.equal(replaced, "unknown");
	assert.equal(readFileSync(join(destination, "other"), "utf8"), "keep");
});

test("the private inventory pins raw bytes, count, kind, paths, volume and depth without following links", () => {
	const root = realpathSync(tempFolderOfATest("private-inputs-"));
	const stage = join(root, "stage");
	const folder = join(stage, "sheets/@ink");
	mkdirSync(folder, { recursive: true });
	const path = join(stage, patch);
	writeFileSync(path, bytes);
	writeFileSync(join(stage, member), bytes);
	const key = () => dependencyKey(stage, [patch, member], "ink");
	const pin = key();
	writeFileSync(path, Buffer.from([254, 0, 3]));
	assert.notEqual(key(), pin);
	writeFileSync(path, bytes);
	chmodSync(path, 0o700);
	assert.notEqual(key(), pin);
	chmodSync(path, 0o600);
	linkSync(path, join(root, "other"));
	assert.throws(() => privateInventory(stage), /single-link/);
	rmSync(join(root, "other"));
	symlinkSync(stage, join(root, "alias"));
	assert.throws(() => privateInventory(join(root, "alias")), /canonical/);
	symlinkSync(root, join(folder, "escape"));
	assert.throws(() => privateInventory(stage), /single-link/);
	unlinkSync(join(folder, "escape"));
	assert.ok(lstatSync(root).isDirectory());
	writeFileSync(path, Buffer.alloc(2 * 1024 * 1024 + 1));
	assert.throws(() => privateInventory(stage), /bounded/);
	rmSync(path);
	mkdirSync(join(folder, "a/".repeat(16)), { recursive: true });
	assert.throws(() => privateInventory(stage), /folders/);
});
