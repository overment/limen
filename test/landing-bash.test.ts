import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { landingBash, landingBashAvailable, landingBwrapArguments } from "../extension/landing-bash.ts";
import { shellQuoted } from "../extension/sandbox-plan.ts";
import { disposableGitEnvironment, HOST_GIT } from "../host/artifact-step.ts";
import { IDENTITY } from "./repository-templates.ts";
import { endEachProcessOf, processesOf, sleepThatOnlyThisTestStarts } from "./run-in-the-sandbox.ts";
import { whereTheSandboxRuns } from "./sandbox-runs.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";
import { until } from "./session.ts";

const NEEDS_HOST = "sandbox-exec cannot apply a second profile";

function checkout(t: TestContext) {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "limen-landing-bash-")));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const code = join(scratch, 'combined "heads"');
	mkdirSync(code);
	const git = (...args: string[]) =>
		execFileSync(HOST_GIT, args, { cwd: code, env: disposableGitEnvironment(scratch) });
	git("init", "-q", "--template=");
	writeFileSync(join(code, "file"), "alpha\n");
	git("add", "file");
	git(...IDENTITY, "commit", "-qm", "First");
	writeFileSync(join(code, "file"), "alpha\nbeta\n");
	return { code, scratch };
}

test("the landing bubblewrap command isolates the network and processes and has no writable file mount", () => {
	const code = "/home/developer/scratch/combined heads";
	const args = landingBwrapArguments(code);
	for (const flag of [
		"--unshare-user",
		"--disable-userns",
		"--unshare-pid",
		"--unshare-net",
		"--unshare-ipc",
		"--die-with-parent",
		"--new-session",
		"--clearenv",
	]) {
		assert.ok(args.includes(flag), flag);
	}
	assert.deepEqual(args.slice(-10), [
		"--dev-bind",
		"/dev/null",
		"/dev/null",
		"--ro-bind",
		code,
		code,
		"--remount-ro",
		"/",
		"--chdir",
		code,
	]);
	for (const [index, flag] of args.entries()) {
		if (flag === "--ro-bind" || flag === "--ro-bind-try") {
			const source = args[index + 1];
			assert.equal(args[index + 2], source);
			assert.ok(source === code || /^\/(usr\/)?(lib(64)?|bin\/[a-z]+)$/.test(source ?? ""), source);
		}
	}
	for (const path of ["/bin/bash", "/usr/bin/git", "/usr/bin/grep"]) {
		assert.equal(args[args.indexOf(path) - 1], "--ro-bind");
	}
	for (const forbidden of [
		"--bind",
		"--bind-try",
		"--dev",
		"--proc",
		"--tmpfs",
		"/etc",
		"/tmp",
		"/home",
		"/usr",
		"/proc",
	]) {
		assert.ok(!args.includes(forbidden), forbidden);
	}
});

test("landing Bash refuses a relative checkout and an already cancelled call before starting", async () => {
	await assert.rejects(landingBash(".", "true"), /combined checkout/);
	await assert.rejects(landingBash(".", "true", AbortSignal.abort()), { name: "AbortError" });
});

test(
	"landing Bash can explore the combined checkout and its real Git history",
	skippedInsideTheSandbox(NEEDS_HOST, whereTheSandboxRuns("Bash reads a disposable Git checkout")),
	async (t) => {
		const { code } = checkout(t);
		assert.equal(landingBashAvailable(), true);
		const command = [
			"ls -la | grep -q file",
			"find . -name file",
			"grep beta file | sed s/beta/BETA/",
			"git log -1 --format=%s",
			"git show HEAD:file",
			"git diff -- file | grep '^+beta'",
		].join(" && ");
		assert.equal(await landingBash(code, command), "./file\nBETA\nFirst\nalpha\n+beta\n");
	},
);

test(
	"landing Bash cannot write, read through links, contact the host, or reach its secrets or processes",
	skippedInsideTheSandbox(NEEDS_HOST, whereTheSandboxRuns("the kernel confines each Bash command")),
	async (t) => {
		const { code, scratch } = checkout(t);
		const secret = join(scratch, ".git-credentials");
		writeFileSync(secret, "private\n");
		writeFileSync(join(scratch, ".gitconfig"), "[user]\nname = private\n");
		symlinkSync(secret, join(code, "link"));
		const head = readFileSync(join(code, ".git/HEAD"), "utf8");
		const server = createServer((socket) => socket.end()).listen(0, "127.0.0.1");
		t.after(() => {
			server.close();
		});
		await once(server, "listening");
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const attempts = [
			"echo changed > file",
			"echo changed > .git/HEAD",
			"git update-ref refs/heads/changed HEAD",
			"echo changed > ../outside",
			"echo changed > link",
			"echo changed > created",
			"cat link",
			`cat ${shellQuoted(secret)}`,
			"cat ../.gitconfig",
			"git config --global --get user.name",
			"cat /etc/passwd",
			"cat /proc/1/environ",
			'test -n "$LIMEN_LANDING_TEST_SECRET"',
			"echo leaked >&3",
			`kill -0 ${process.pid}`,
			`exec 8<>/dev/tcp/127.0.0.1/${address.port}`,
		];
		const checks = attempts.map((command) => `if (${command}) >/dev/null 2>&1; then echo ${shellQuoted(command)}; fi`);
		process.env.LIMEN_LANDING_TEST_SECRET = "private";
		try {
			assert.equal(await landingBash(code, checks.join("\n")), "");
		} finally {
			delete process.env.LIMEN_LANDING_TEST_SECRET;
		}
		assert.equal(readFileSync(join(code, "file"), "utf8"), "alpha\nbeta\n");
		assert.equal(readFileSync(join(code, ".git/HEAD"), "utf8"), head);
		assert.equal(readFileSync(secret, "utf8"), "private\n");
		assert.ok(!existsSync(join(scratch, "outside")) && !existsSync(join(code, "created")));
	},
);

test(
	"landing Bash rejects failed or oversized output, cancels and leaves no jobs even with job control",
	skippedInsideTheSandbox(NEEDS_HOST, whereTheSandboxRuns("the shell runs and stops real commands")),
	async (t) => {
		const { code } = checkout(t);
		await assert.rejects(landingBash(code, "exit 7"));
		await assert.rejects(landingBash(code, "printf '%16385s' x"));
		const background = sleepThatOnlyThisTestStarts(5);
		const foreground = sleepThatOnlyThisTestStarts(6);
		t.after(() => endEachProcessOf([background, foreground]));
		await landingBash(code, `set -m; ${background} >/dev/null 2>&1 & echo started`);
		await until(() => !processesOf(background).length, "background process ended");
		const stop = new AbortController();
		const jobs = `set -m; ${background} >/dev/null 2>&1 & ${foreground}`;
		const cancelled = assert.rejects(landingBash(code, jobs, stop.signal), { name: "AbortError" });
		const running = () => processesOf(foreground).length + processesOf(background).length;
		await until(() => running() === 2, "both processes started");
		stop.abort();
		await cancelled;
		await until(() => running() === 0, "both cancelled processes ended");
		await assert.rejects(landingBash(code, foreground), /timed out/);
		await until(() => !processesOf(foreground).length, "timed out process ended");
	},
);
