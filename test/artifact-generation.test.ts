import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { shellQuoted } from "../extension/sandbox-plan.ts";
import { generateArtifacts } from "../host/artifact-generation.ts";
import { artifactSlot, verifiedArtifacts } from "../host/base-artifacts.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { hostWorld, REPOSITORY } from "./host-world.ts";
import { IDENTITY } from "./repository-templates.ts";
import { endEachProcessOf, processesOf, sleepThatOnlyThisTestStarts } from "./run-in-the-sandbox.ts";
import { whereTheSandboxRuns } from "./sandbox-runs.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";
import { until } from "./session.ts";

const signal = new AbortController().signal;
const report = 'cp README.md "$LIMEN_BASE_ARTIFACTS/report"';

function project(platform = process.platform) {
	const world = hostWorld();
	mkdirSync(world.runsRoot);
	const runsRoot = realpathSync(world.runsRoot);
	const home = join(world.base, "owner");
	mkdirSync(home);
	const sandbox = sandboxChoiceOf({ runsFolder: runsRoot }, { platform, home });
	const host = { repository: REPOSITORY, runsRoot, sandbox, cloneUrl: world.bare };
	const base = { repositoryId: 12345, branch: "main", commit: world.gitIn(world.bare, "rev-parse", "HEAD") };
	const withCommand = (command: string, timeoutMs = 30_000) => ({
		...host,
		baseArtifacts: () => ({ command, timeoutMs, keep: 1, toolchainDigest: "c".repeat(64) }),
	});
	return { world, home, base, withCommand };
}

test("checkout verification and Linux cleanup cannot run git or rm from a relative PATH entry", async () => {
	const { world, base, withCommand } = project("linux");
	const code = join(world.base, "source");
	world.gitIn(world.base, "clone", "--quiet", world.bare, code);
	mkdirSync(join(code, "tools"));
	for (const program of ["git", "rm"]) {
		writeFileSync(join(code, "tools", program), "#!/bin/sh\nexit 77\n", { mode: 0o755 });
	}
	world.gitIn(code, "add", "tools");
	world.gitIn(code, ...IDENTITY, "commit", "-qm", "Checkout with local programs");
	base.commit = world.gitIn(code, "rev-parse", "HEAD");
	const host = { ...withCommand(report), cloneUrl: code };
	const before = process.env.PATH;
	process.env.PATH = "tools::.:/usr/bin:/bin";
	try {
		await generateArtifacts(host, base, signal, async (shell, args, { cwd, env }) => {
			const command = args[1] ?? "";
			const start = command.lastIndexOf("; limen_status=");
			assert.ok(start > 0);
			const pointer = join(cwd, ".git", "commondir");
			writeFileSync(pointer, "decoy");
			const cleanup = spawnSync(shell, ["-c", `true${command.slice(start)}`], { cwd, env });
			assert.equal(cleanup.status, 0);
			assert.equal(existsSync(pointer), false);
			assert.doesNotMatch(command, /tools::|tools:|:\.:/);
			assert.ok(env.LIMEN_BASE_ARTIFACTS);
			writeFileSync(join(env.LIMEN_BASE_ARTIFACTS, "report"), "done");
			return "";
		});
	} finally {
		process.env.PATH = before;
	}
});

test(
	"an external generator can read its checkout but cannot list sibling caches or runs",
	skippedInsideTheSandbox("a run cannot start a second sandbox", whereTheSandboxRuns("the generator needs it")),
	async () => {
		const { home, withCommand, base } = project();
		const { runsRoot } = withCommand(report);
		const caches = join(runsRoot, ".base-artifacts");
		for (const parent of [runsRoot, caches]) {
			mkdirSync(join(parent, "sibling"), { recursive: true, mode: 0o700 });
		}
		const command = [
			`for entry in ${shellQuoted(runsRoot)}/* ${shellQuoted(caches)}/*; do`,
			'case "$entry" in */sibling) exit 1;; esac',
			"done",
			report,
		].join("\n");
		const previous = process.env.HOME;
		process.env.HOME = home;
		try {
			assert.equal(await generateArtifacts(withCommand(command), base, signal), "generated");
		} finally {
			process.env.HOME = previous;
		}
	},
);

const generator = new URL("../host/artifact-generation.ts", import.meta.url);
const watch = `
import assert from "node:assert/strict";
import { generateArtifacts } from ${JSON.stringify(generator)};
const { host, recipe, base } = JSON.parse(process.argv[1]);
const generation = generateArtifacts({ ...host, baseArtifacts: () => recipe }, base, new AbortController().signal);
await assert.rejects(generation, /timed out/);
`;

test(
	"the generator and a separate group end at the deadline even when the watch stalls",
	skippedInsideTheSandbox("a run cannot start a second sandbox", whereTheSandboxRuns("the generator needs it")),
	async (t) => {
		await interruptedGeneration(t, "stall");
	},
);

test(
	"the generator and a separate group end after watch death and a new watch can generate again",
	skippedInsideTheSandbox("a run cannot start a second sandbox", whereTheSandboxRuns("the generator needs it")),
	async (t) => {
		await interruptedGeneration(t, "kill");
	},
);

async function interruptedGeneration(t: TestContext, interruption: "stall" | "kill") {
	const stalled = interruption === "stall";
	const { withCommand, base } = project();
	const main = sleepThatOnlyThisTestStarts(5);
	const other = sleepThatOnlyThisTestStarts(6);
	const command = `${report}; set -m; (trap '' TERM HUP; cd /; exec ${other}) & ${main}`;
	const host = withCommand(command, stalled ? 3000 : 60_000);
	const recipe = host.baseArtifacts();
	const entry = artifactSlot(host, base, recipe, true);
	const argv = ["--input-type=module", "-e", watch, JSON.stringify({ host, recipe, base })];
	const parent = spawn(process.execPath, argv, { stdio: ["ignore", "ignore", "inherit"] });
	const exited = once(parent, "exit");
	t.after(() => {
		parent.kill("SIGKILL");
		endEachProcessOf([main, other]);
	});
	const both = (count: number) => [main, other].every((program) => processesOf(program).length === count);
	await until(() => both(1), "the two generator processes start", 30_000);
	assert.ok(parent.kill(stalled ? "SIGSTOP" : "SIGKILL"));
	await until(() => both(0), "both groups end without the watch", 10_000);
	assert.equal(verifiedArtifacts(entry), undefined);
	if (stalled) {
		assert.ok(parent.kill("SIGCONT"));
		assert.deepEqual(await exited, [0, null]);
		return;
	}
	assert.deepEqual(await exited, [null, "SIGKILL"]);
	assert.equal(await generateArtifacts(withCommand(report), base, signal), "generated");
}
