// S1 · Spawn, detached. A job gets its own worktree and branch from the base commit, the exact task bytes and an
// engine environment without the caller's Herdr pane or Pi session; reading a running job leaves its index alone;
// a workspace job works in one child repository; each refusal leaves no job, worktree or branch behind.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
	git,
	jobDir,
	jobFile,
	limen,
	OMP_REFUSED,
	type Plant,
	plant,
	release,
	repository,
	spawnJob,
	TICKET,
	waitJob,
} from "./plant.ts";

let p: Plant;
before(async () => {
	p = await plant();
});
after(() => p.cleanup());

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
// What a half-made job would leave: a job dir, a worktree, a branch. A group leaves a cabinet, a picture watch a Git hook.
const traces = () => [
	readdirSync(join(p.root, ".limen/jobs")),
	git(p.root, "worktree", "list", "--porcelain"),
	git(p.root, "branch", "--list"),
	[".limen/groups", ".git/hooks/reference-transaction"].filter((path) => existsSync(join(p.root, path))),
];

test("each refusal exits 1, names its cause and leaves no job, worktree or branch; every way to OMP is one", async (context) => {
	const draft = "spec/features/active/F002-draft/ticket.md";
	await mkdir(join(p.root, "spec/features/active/F002-draft"));
	context.after(() => rm(join(p.root, "spec/features/active/F002-draft"), { recursive: true }));
	await writeFile(join(p.root, draft), "# F002 · Not committed yet\n");
	git(p.root, "worktree", "add", "-q", "-b", "hand", join(p.parent, "hand")); // a worktree Limen did not make
	const clean = traces();
	const omp = ["--engine", "omp", "--provider", "p", "--model", "m", "--thinking", "high"];
	const refusals: ReadonlyArray<readonly [readonly string[], string, Record<string, string>?]> = [
		[["spawn", `Implement F002. Ticket: ${draft}`], draft],
		[["spawn", "--branch", "hand", "work"], `in ${join(p.parent, "hand")}, which Limen did not make; use --review`],
		[["spawn", "--role", "coordinator", "work"], "coordinator"],
		[["spawn", "--engine", "claude", "work"], "--engine"],
		[["spawn", "--engine", "pi", "work"], "PATH", { PATH: "/usr/bin:/bin" }],
		[["spawn", "--engine", "pi", "--extension", "missing.ts", "work"], "missing.ts"],
		[["spawn", "--provider", "pi-claude", "--model", "claude-fable-5-2", "work"], "pi install", { HOME: p.bin }],
		[["spawn", "--engine", "devin", "--tab", "work"], "detached only"],
		[["spawn", "--engine", "devin", "--thinking", "high", "work"], "--thinking"],
		[["spawn", "--engine", "devin", "--provider", "windows", "work"], "macos or linux"],
		[["spawn", "--engine", "devin", "work"], "DEVIN_API_KEY"],
		[["spawn", "--engine", "omp", "work"], OMP_REFUSED],
		[["spawn", "work"], OMP_REFUSED, { LIMEN_ENGINE: "omp" }],
		[["continue", "any", "work", "--engine", "omp"], OMP_REFUSED],
		[["group", "start", "any", "--team", "pi:p/m:high", "--team", "omp:p/m:high"], OMP_REFUSED],
		[["keeper", TICKET, "--job", "any", ...omp], OMP_REFUSED],
		[["github", "review", p.root, "1", ...omp], OMP_REFUSED],
		[["github", "work", p.root, "1", ...omp, "--task", "work"], OMP_REFUSED],
		[["picture", "tick", ...omp], OMP_REFUSED],
		[["picture", "watch", "on", ...omp], OMP_REFUSED],
	];
	for (const [args, cause, env] of refusals) {
		const run = limen(p, args, env ? { env } : {});
		assert.equal(run.status, 1, args.join(" "));
		assert.ok(run.stderr.includes(cause), `${args.join(" ")}: ${run.stderr}`);
	}
	assert.deepEqual(traces(), clean);
});

test("a detached job runs in its own worktree from the base with the exact task and a clean engine environment", async () => {
	const base = git(p.root, "rev-parse", "HEAD");
	const task = `block\ncommit\nsay all done\n\nTicket: ${TICKET}  \n\t'quoted' $HOME \`tick\`\n`;
	const caller = {
		PI_SESSION_ID: "coord",
		PI_SESSION_FILE: join(p.parent, "coord.jsonl"),
		HERDR_ENV: "1",
		HERDR_PANE_ID: "p1",
		LIMEN_JOB_ID: "2026-10-08-f001-coordinator-1a2b3c4d",
		LIMEN_HOSTED: "1",
	};
	const id = spawnJob(p, task, ["--detached", "--label", "F001 demo"], { env: caller });
	const dir = jobDir(p, id);
	const tree = jobFile(p, id, "worktree");
	assert.deepEqual([git(tree, "branch", "--show-current"), git(tree, "rev-parse", "HEAD")], [`limen/${id}`, base]);
	await rm(join(dir, "spawner")); // `jobs` below reads the picture's link to the spawner job, `spawned-by`, alone.

	// Plain `git status` on stale stat data rewrites the index under the worker's own `git add` (43c01cf).
	const index = join(git(tree, "rev-parse", "--absolute-git-dir"), "index");
	await utimes(join(tree, "README.md"), new Date(0), new Date(0));
	const bytes = readFileSync(index);
	for (const read of [["jobs"], ["status"], ["jobs", id]]) {
		assert.equal(limen(p, read).status, 0, read.join(" "));
	}
	assert.deepEqual(readFileSync(index), bytes);

	await release(dir);
	assert.deepEqual([waitJob(p, id), readFileSync(join(dir, "task.md"), "utf8")], ["ended", task]);
	assert.equal(readFileSync(join(dir, "fake-task.txt"), "utf8"), task);
	const argv: string[] = json(join(dir, "fake-argv.json"));
	assert.ok(!argv.some((value) => value.includes("say all done")), "the task stays out of argv");
	// No engine, model or reasoning level was named: the package fallback is Pi with Opus 5.5 over the Claude bridge at high.
	const route = /^pi .* --extension \S+\/pi-claude-bridge --model pi-claude\/claude-opus-5-5 --thinking high @/s;
	assert.match(`${jobFile(p, id, "engine")} ${argv.join(" ")}`, route);
	const leak = /^(HERDR_|PI_SESSION_|LIMEN_HOSTED$)/; // A hosted caller's flag would turn off the detached note check.
	const leaked = json(join(dir, "fake-env.json")).filter((name: string) => leak.test(name));
	assert.deepEqual(leaked, []);
	const commits = git(p.root, "rev-list", `${base}..limen/${id}`).split("\n");
	assert.equal(commits.length, 1);
	assert.deepEqual([git(p.root, "rev-parse", "HEAD"), git(p.root, "status", "--porcelain")], [base, ""]);
	const shown = limen(p, ["jobs", id]);
	assert.ok(shown.stdout.includes(commits[0]?.slice(0, 7) ?? "?"), shown.stdout);
	assert.ok(shown.stdout.includes("all done"), shown.stdout);
	assert.ok(shown.stdout.includes(`\n  spawned-by job ${caller.LIMEN_JOB_ID}\n`), shown.stdout);

	// A served model other than the requested one shows both; a turn copied from a parent session is not counted.
	const usage = { input: 1, output: 10, cacheRead: 100, cacheWrite: 1000 };
	const turn = (timestamp: string, model: string) =>
		JSON.stringify({ type: "message", timestamp, message: { role: "assistant", provider: "p", model, usage } });
	const now = new Date().toISOString();
	const turns = [turn("2020-01-01T00:00:00.000Z", "parent"), turn(now, "other"), turn(now, "other")];
	await writeFile(join(dir, "session", "turns.jsonl"), `${turns.join("\n")}\n`);
	const detail = limen(p, ["jobs", id]).stdout;
	assert.ok(detail.includes("model served p/other · requested pi-claude/claude-opus-5-5"), detail);
	assert.ok(detail.includes("tokens 2 turns · input 2 · output 20 · cache read 200 · cache write 2,000"), detail);
	const again = spawnJob(p, "say again", ["--branch", `limen/${id}`]); // a job's own worktree is reused
	assert.deepEqual([waitJob(p, again), jobFile(p, again, "worktree")], ["ended", tree]);
});

test("a workspace job works in one child repository", async () => {
	const workspace = join(p.parent, "workspace");
	await Promise.all(["api", "web"].map((name) => repository(join(workspace, name))));
	assert.equal(limen(p, ["workspace", "init"], { cwd: workspace }).status, 0);
	const id = spawnJob(p, "commit", ["--repo", "api", "--engine", "pi"], { cwd: workspace });
	assert.equal(waitJob(p, id, { cwd: workspace }), "ended");
	const dir = join(workspace, ".limen/jobs", id);
	assert.equal(readFileSync(join(dir, "repo"), "utf8"), "api\n");
	assert.match(limen(p, ["jobs", id], { cwd: workspace }).stdout, /\n {2}spawned-by user \S+, parent .+ \(pid \d+\)\n/);
	assert.equal(git(join(workspace, "api"), "rev-list", "--count", `main..limen/${id}`), "1");
	assert.equal(git(join(workspace, "web"), "branch", "--list", `limen/${id}`), "");
});
