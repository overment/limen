// S5 · Land. One plant whose main already holds more test lines than its cap. Every refusal must exit 1 and leave main
// where it was; the candidates that pass land by fast-forward and by merge beside another session's uncommitted file.
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { git, jobDir, jobFile, limen, type Plant, plant, release, spawnJob, TICKET, waitJob } from "./plant.ts";

let p: Plant;
let main: string;
const job = { a: "", b: "", running: "", empty: "", failed: "", ticket: "" };
const lines = (n: number) => "x\n".repeat(n);

before(async () => {
	p = await plant();
	await appendFile(join(p.root, "spec/vision.md"), "\n`test/` holds at most 5 lines.\n");
	await mkdir(join(p.root, "test")).then(() => writeFile(join(p.root, "test/old.test.ts"), lines(8)));
	git(p.root, "add", "-A");
	git(p.root, "commit", "-q", "-m", "main is over its test cap");
	main = git(p.root, "rev-parse", "main");
});
after(() => p.cleanup());

// Each test spawns the jobs it needs, so no single test carries every spawn under npm test's per-test limit.
function done(task: string, flags: readonly string[] = []): string {
	const id = spawnJob(p, `${task}\nfinish`, flags);
	assert.equal(waitJob(p, id), "done");
	return id;
}

// Each spawn prunes the worktrees of finished jobs, so a branch gets its extra commit in a worktree of its own.
async function amend(id: string, files: Readonly<Record<string, string>>, subject = "candidate"): Promise<void> {
	const worktree = join(p.parent, `amend-${id}`);
	git(p.root, "worktree", "add", "-q", "--force", worktree, jobFile(p, id, "branch"));
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(worktree, path)), { recursive: true }).then(() => writeFile(join(worktree, path), text));
	}
	git(worktree, "add", "-A");
	git(worktree, "commit", "-q", "-m", subject);
	git(p.root, "worktree", "remove", "--force", worktree);
}

/** Lands `id` expecting a refusal that leaves main where it was; returns stderr. */
function refused(id: string, env: Readonly<Record<string, string>> = {}, flags: readonly string[] = ["--yes"]): string {
	const run = limen(p, ["land", id, ...flags], { env });
	assert.equal(run.status, 1, `${id} landed: ${run.stdout}`);
	assert.deepEqual([git(p.root, "rev-parse", "main"), git(p.root, "rev-parse", "HEAD")], [main, main]);
	return run.stderr;
}

test("a running, an empty and a failed job are refused; a job without finish is failed, and status and land name its next step", async () => {
	job.running = spawnJob(p, "commit\nblock\nfinish");
	const ended = spawnJob(p, "commit"); // it exits 0 and never calls finish
	job.empty = done("say nothing to commit");
	job.failed = spawnJob(p, "commit\nfail 3", ["--label", "demo · F001"]);
	assert.equal(waitJob(p, job.failed), "failed");
	assert.match(limen(p, ["board"]).stdout, /`F001-demo` \(🟠 ACTIVE\)[^\n]*\n {2}- last job failed: demo · F001/);
	refused(job.running);
	await release(jobDir(p, job.running));
	assert.equal(waitJob(p, job.running), "done");
	[job.empty, job.failed].map((id) => refused(id));
	const step = `limen continue ${ended} "Call finish with your handoff."`;
	assert.deepEqual([waitJob(p, ended), refused(ended).includes(`may be complete. \`${step}`)], ["failed", true]);
	assert.ok(limen(p, ["status"]).stdout.includes(`${ended}) · failed: ended without finish; its work may be complete`));
});

test("another target, a group member, a staged target and a dirty file in the merge are refused", async () => {
	job.a = done("commit");
	// --onto names a branch that is not checked out.
	git(p.root, "branch", "other");
	refused(job.a, {}, ["--onto", "other", "--yes"]);
	assert.equal(git(p.root, "rev-parse", "other"), main);
	// A member of a group whose cabinet names it asks to land its own team's job: only the land rule stops it.
	const record = jobDir(p, job.a);
	await mkdir(join(p.root, ".limen/groups/g1"), { recursive: true });
	const run = { root: p.root, members: [{ id: job.a, team: "t1" }] };
	await writeFile(join(p.root, ".limen/groups/g1/run.json"), JSON.stringify(run));
	await Promise.all([writeFile(join(record, "group"), "g1\n"), writeFile(join(record, "team"), "t1\n")]);
	refused(job.a, { LIMEN_GROUP_ID: "g1", LIMEN_TEAM_ID: "t1", LIMEN_JOB_ID: job.a, LIMEN_CONTEXT_ROOT: p.root });
	const made = [join(p.root, ".limen/groups"), join(record, "group"), join(record, "team")];
	await Promise.all(made.map((path) => rm(path, { recursive: true })));
	await writeFile(join(p.root, "staged.txt"), "staged\n");
	git(p.root, "add", "staged.txt");
	assert.match(refused(job.a), /staged\.txt/);
	git(p.root, "rm", "-qf", "staged.txt");
	const [file = ""] = git(p.root, "diff", "--name-only", `main...${jobFile(p, job.a, "branch")}`).split("\n");
	await writeFile(join(p.root, file), "another session\n");
	assert.ok(refused(job.a).includes(file));
	assert.equal(await readFile(join(p.root, file), "utf8"), "another session\n");
	await rm(join(p.root, file));
});

test("a bad ticket ends its job with open checks and is refused with the keeper command; so are test lines past the cap", async () => {
	// The job changes its ticket to touch no known place and to carry an unknown field.
	job.ticket = spawnJob(p, "block\ncommit\nfinish");
	const text = (await readFile(join(p.root, TICKET), "utf8")).replace("demo.place", "nope");
	await writeFile(join(jobFile(p, job.ticket, "worktree"), TICKET), text.replace("opened", "size: big\nopened"));
	await release(jobDir(p, job.ticket));
	assert.equal(waitJob(p, job.ticket), "done");
	assert.match(jobFile(p, job.ticket, "open-checks"), /^ticket check: error \S+:4: unknown ticket field "size"; fix/m);
	assert.match(limen(p, ["jobs", job.ticket]).stdout, /done with open checks/);
	const stderr = refused(job.ticket);
	assert.ok(stderr.includes(`${TICKET}:3`), stderr);
	assert.ok(stderr.includes(`limen keeper ${TICKET} --job ${job.ticket}`), stderr);
	await amend(job.running, { "test/new.test.ts": lines(1) });
	// main holds 8 lines, the cap is 5, the branch adds 1: 9 lines, 1 to remove.
	assert.match(refused(job.running), /\b9\b[^\n]*\b5\b[^\n]*\b1\b/);
});

test("a done job fast-forwards without --yes off a TTY, a landed branch is deleted, and a merge lands beside an uncommitted file and closes its ticket in private planning too; ticket done names what it leaves uncommitted", async () => {
	// B starts from the same main as A and removes test lines, leaving test/ still over the cap.
	job.b = done("commit", ["--label", "demo · F001"]);
	// F001 links a series file and a sibling ticket (F002, active), and its proof names no commit (F974). Links in a fenced
	// block or a code span are quoted examples and stay as written.
	const [text, f002] = [await readFile(join(p.root, TICKET), "utf8"), TICKET.replace(/F001-demo/, "F002-n")];
	const [fence, span] = ["```\n[f](../../series/s.md)\n```\n", "`[c](../F002-n/)`"];
	const two = { [TICKET]: `${text}${fence}[s](../../series/s.md) ${span} [n](../F002-n/#o)\n`, [f002]: text };
	await amend(job.b, { ...two, "spec/features/series/s.md": "", [TICKET.replace("ticket", "proof")]: "x\n" });
	await amend(job.b, { "test/old.test.ts": lines(6) });
	await amend(job.a, { "a1.txt": "" }, "F001 another job's commit");
	await amend(job.a, { "a2.txt": "" }, "F009 one more");
	const a = git(p.root, "rev-parse", jobFile(p, job.a, "branch"));
	assert.match(limen(p, ["land", job.a]).stdout, /names no ticket, so nothing closed\. Its commits name F009, F001;/);
	assert.equal(git(p.root, "rev-parse", "main"), a);
	await writeFile(join(p.root, "draft.txt"), "another session drafts\n");
	const status = git(p.root, "status", "--porcelain");
	const b = git(p.root, "rev-parse", jobFile(p, job.b, "branch"));
	await writeFile(join(p.root, ".limen/planning-source"), "private\n");
	const [, moved = ""] = /land: closed (\S+F001-demo) in \w+;/.exec(limen(p, ["land", job.b, "--yes"]).stdout) ?? [];
	const shown = git(p.root, "show", `main:${moved}/ticket.md`, `main:${moved}/proof.md`).split("\n").slice(-7);
	const kept = `${fence}[s](../../../series/s.md) ${span} [n](../../../active/F002-n/#o)`;
	assert.deepEqual(shown, [...kept.split("\n"), "x", "", `Landed in ${git(p.root, "rev-parse", "main^")}.`]);
	assert.equal(git(p.root, "branch", "--list", jobFile(p, job.a, "branch"), jobFile(p, job.b, "branch")), "");
	assert.deepEqual(git(p.root, "log", "-1", "--format=%P", "main^").split(" "), [a, b]);
	assert.equal(git(p.root, "show", "main:test/old.test.ts"), lines(6).trim());
	assert.equal(git(p.root, "status", "--porcelain"), status);
	const board = git(p.root, "show", "main:spec/build.md");
	assert.match(board, /Current[^#]*## NOW\n\n<!--.*-->\n\n- .*\n\n## [\s\S]*`F001-demo` \(🟢 PROVEN\).*landed \d/);
	await mkdir(join(p.root, "spec/features/active/F004-x"));
	await writeFile(join(p.root, "spec/features/active/F004-x/ticket.md"), "# F004 · x\n");
	assert.match(limen(p, ["ticket", "done", "F004"]).stdout, /F004-x stays uncommitted: Git does not track \S+-x$/m);
});

test("a land that conflicts beside an uncommitted file aborts and leaves the checkout as it was", async () => {
	await amend(job.empty, { "README.md": "the job's readme\n" });
	await writeFile(join(p.root, "README.md"), "main's readme\n");
	git(p.root, "commit", "-q", "-am", "main edits the readme");
	main = git(p.root, "rev-parse", "main");
	const status = git(p.root, "status", "--porcelain");
	refused(job.empty);
	assert.equal(git(p.root, "status", "--porcelain"), status);
	assert.equal(await readFile(join(p.root, "README.md"), "utf8"), "main's readme\n");
	assert.equal(await readFile(join(p.root, "draft.txt"), "utf8"), "another session drafts\n");
});
