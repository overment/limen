import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runArtifactStep } from "../host/artifact-step.ts";
import { type Batch, verifyLanding } from "../host/landing-check.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { FAKE_TOKEN } from "./fake-gh.ts";
import { hostWorld, REPOSITORY } from "./host-world.ts";
import { IDENTITY } from "./repository-templates.ts";
import { whereTheSandboxRuns } from "./sandbox-runs.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";

function project() {
	const { bare, base, gitIn, runsRoot } = hostWorld();
	const code = join(base, "source");
	gitIn(base, "clone", "--quiet", bare, code);
	const main = gitIn(code, "rev-parse", "HEAD");
	const add = (issue: number, file: string) => {
		gitIn(code, "checkout", "-qb", `run/${issue}`, main);
		writeFileSync(join(code, file), `${issue}\n`);
		gitIn(code, "add", file);
		gitIn(code, ...IDENTITY, "commit", "-qm", `Add ${file}`);
		gitIn(code, "push", "-q", "origin", "HEAD");
		const head = gitIn(code, "rev-parse", "HEAD");
		return { kind: "merge", issue, pullRequest: issue + 10, head, method: "squash" } as const;
	};
	const localCopy = { folder: join(runsRoot, "mirror.git"), say: () => undefined };
	gitIn(base, "clone", "--quiet", "--bare", bare, localCopy.folder);
	const sandbox = sandboxChoiceOf({ runsFolder: runsRoot }, { platform: process.platform, home: base });
	const host = { runsRoot, sandbox, repository: REPOSITORY, cloneUrl: bare, localCopy };
	const batch = {
		repositoryId: 7,
		branch: "main",
		base: main,
		heads: [add(1, "one")],
		key: "a".repeat(64),
		check: { command: "test -f one", timeoutMs: 30_000 },
	} satisfies Batch;
	return { batch, host, add, gitIn, folder: join(runsRoot, ".landing", "7") };
}

const failure = `failure-${"a".repeat(64)}.json`;
const signal = new AbortController().signal;
const confirm = () => undefined;

test("a conflict in the middle leaves both clean heads in one disposable check and the mirror untouched", async () => {
	const { batch, host, add, gitIn, folder } = project();
	const heads = [...batch.heads, add(2, "one"), add(3, "three")];
	let checks = 0;
	let tree = "";
	const dropped = { pullRequest: 12, diagnosis: "Incompatible additions to one" };
	const result = await verifyLanding(
		host,
		{ ...batch, heads },
		signal,
		confirm,
		async (_, args, { cwd, env }) => {
			checks++;
			tree = gitIn(cwd, "rev-parse", "HEAD^{tree}");
			assert.equal(readFileSync(join(cwd, "one"), "utf8"), "1\n");
			assert.equal(readFileSync(join(cwd, "three"), "utf8"), "3\n");
			assert.equal(existsSync(join(cwd, ".git/objects/info/alternates")), false);
			assert.equal(env.GH_TOKEN, undefined);
			assert.ok(args.join(" ").includes(batch.check.command));
			return "";
		},
		async (_, evidence) => {
			assert.equal(evidence.combination, undefined);
			assert.match(evidence.output, /CONFLICT/);
			return JSON.stringify({ drop: 12, diagnosis: dropped.diagnosis });
		},
	);
	assert.ok(result.passed, result.problem);
	assert.equal(result.trees[13], tree);
	assert.deepEqual(result.included, [11, 13]);
	assert.deepEqual(result.conflicts, [12]);
	assert.deepEqual(result.dropped, dropped);
	assert.equal(checks, 1);
	assert.deepEqual(readdirSync(folder), [failure]);
	assert.deepEqual(JSON.parse(readFileSync(join(folder, failure), "utf8")).conflicts, [12]);
	assert.equal(gitIn(host.localCopy.folder, "branch", "--list"), "* main");
	assert.equal(gitIn(host.cloneUrl, "rev-parse", "main"), batch.base);
});

test("no integration for clean heads; only one decision and one fresh check even if the subset fails", async () => {
	const { batch, host, add, folder } = project();
	const heads = [...batch.heads, add(2, "two")];
	let checks = 0;
	let questions = 0;
	const output = "  FAIL two: mismatch\n  expected 3, saw 2\n";
	const run = () =>
		verifyLanding(
			host,
			{ ...batch, heads },
			signal,
			confirm,
			async (_, __, { cwd, logTail }) => {
				checks++;
				if (checks === 1) {
					return "";
				}
				if (checks === 2) {
					writeFileSync(join(cwd, "one"), "poison\n");
					writeFileSync(join(cwd, ".git/config"), "not git\n");
				}
				logTail?.(output);
				throw Error(
					`check ${checks} failed with ${readFileSync(join(cwd, "one"), "utf8").trim()} and ${existsSync(join(cwd, "two"))}`,
				);
			},
			async (_, evidence) => {
				questions++;
				assert.equal(evidence.output, output);
				assert.equal(readFileSync(join(evidence.checkout, "one"), "utf8"), "1\n");
				assert.match(evidence.candidates[0]?.diff ?? "", /\+1\n/);
				assert.match(evidence.candidates[1]?.diff ?? "", /\+2\n/);
				return '{"drop":12,"diagnosis":"two failed"}';
			},
		);
	assert.equal((await run()).passed, true);
	assert.equal(questions, 0);
	const failure = await run();
	assert.equal(failure.passed, false);
	assert.match(failure.problem ?? "", /Subset mergeCheck: check 3 failed with 1 and false/);
	assert.equal(failure.dropped, undefined);
	assert.equal(questions, 1);
	assert.equal(checks, 3);
	assert.equal(readdirSync(folder).length, 1);
});

test("no answer can turn a code conflict into a document resolution", async () => {
	const { batch, host, add } = project();
	const heads = [add(2, "code.ts"), add(3, "code.ts")];
	let checks = 0;
	const result = await verifyLanding(
		host,
		{ ...batch, heads },
		signal,
		confirm,
		async () => {
			checks++;
			return "";
		},
		async () => '{"combine":13}',
	);
	assert.equal(checks, 0);
	assert.equal(result.passed, false);
	assert.match(result.problem ?? "", /No applicable landing decision/);
});

test("a single head fails with a bounded private log; a moved base or branch never reaches the command", async () => {
	const { batch, host, folder } = project();
	const failed = await verifyLanding(host, batch, signal, confirm, async (shell, _, options) => {
		return runArtifactStep(shell, ["-c", "printf '%09000d' 1; echo broken; exit 1"], options);
	});
	assert.equal(failed.passed, false);
	assert.deepEqual(readdirSync(folder), [failure]);
	const record = JSON.parse(readFileSync(join(folder, failure), "utf8"));
	assert.deepEqual(record.heads, batch.heads);
	assert.deepEqual(record.check, batch.check);
	assert.match(record.log, /broken$/);
	assert.ok(record.log.length <= 4096);
	let ran = false;
	const moved = "b".repeat(40);
	for (const change of [{ base: moved }, { heads: batch.heads.map((head) => ({ ...head, head: moved })) }]) {
		const result = await verifyLanding(host, { ...batch, ...change }, signal, confirm, async () => {
			ran = true;
			return "";
		});
		assert.equal(result.passed, false);
		assert.match(result.problem ?? "", /before the check/);
	}
	assert.equal(ran, false);
});

test("a timed out check cannot pass", async () => {
	const { host, batch } = project();
	const result = await verifyLanding(host, batch, signal, confirm, async (shell, _, options) =>
		runArtifactStep(shell, ["-c", "while :; do :; done"], { ...options, timeoutMs: 50 }),
	);
	assert.match(result.problem ?? "", /timed out/);
});

test(
	"the sandbox checks the actual tree, without credentials or access to the mirror, and reports stderr",
	skippedInsideTheSandbox("a run cannot start a second sandbox", whereTheSandboxRuns("mergeCheck needs it")),
	async () => {
		const { host, batch, folder, add } = project();
		const heads = [...batch.heads, add(2, "two")];
		const tool = join(host.cloneUrl, "HEAD");
		const sandbox = {
			...host.sandbox,
			readOnly: [tool],
			commandVariables: { TOOL: tool, GH_TOKEN: FAKE_TOKEN },
		};
		const command = `test -f one && test -z "$GH_TOKEN" && test ! -r '${host.localCopy.folder}/HEAD' || exit 1
test -r "$TOOL" && test -n "$npm_config_cache" && mkdir -p "$npm_config_cache" || exit 1
if test -f two; then echo checked >&2; exit 1; fi`;
		const check = { ...batch.check, command };
		const result = await verifyLanding(
			{ ...host, sandbox },
			{ ...batch, heads, check },
			signal,
			confirm,
			runArtifactStep,
			async (_, evidence) => {
				assert.match(evidence.output, /checked\n/);
				return '{"drop":12,"diagnosis":"two failed"}';
			},
		);
		assert.equal(result.passed, true, result.problem);
		assert.deepEqual(result.included, [11]);
		assert.match(JSON.parse(readFileSync(join(folder, failure), "utf8")).log, /checked/);
	},
);
