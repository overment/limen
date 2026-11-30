// S9 · sweep, prune and recovery: a dead or finished job is cleaned up, a live one is not. One plant, real bin/limen.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { chmod, mkdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	engineEvents,
	git,
	jobDir,
	jobFile,
	limen,
	type Plant,
	plant,
	release,
	spawnJob,
	start,
	until,
	waitJob,
} from "./plant.ts";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
let p: Plant;
before(async () => {
	p = await plant();
	await writeFile(`${p.parent}/home/lsof`, "#!/bin/sh\nexit 2\n", { mode: 0o755 }); // a process list that fails (F974)
});
after(() => p.cleanup());

/** Alive and not a zombie: a zombie answers kill(pid, 0) but has already exited. */
const alive = (pid: number) =>
	/^[^Z]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
const run = (cwd: string, ...args: string[]) => limen(p, args, { cwd, env: { PI_SESSION_ID: "s9" } }).stdout;
const wakes = (dir: string, id: string) =>
	engineEvents(dir).filter((entry) => entry.event !== "notify" && entry.text?.includes(id)).length;

const OWN = "spec/features/active/F002-own.md";
// A child of private-planning job `live` from its worktree: a ticket committed only there is read in the child's own
// worktree (F966); a ticket in neither that worktree nor the plant is one plain line and no job record.
async function privateChild(live: string, own: { cwd: string; env: Record<string, string> }): Promise<string[]> {
	const [ticket, missing, tree] = [OWN, "spec/features/active/F003-none.md", own.cwd];
	await writeFile(join(jobDir(p, live), "planning-source"), "private\n");
	await writeFile(join(tree, ticket), "# F002\n");
	git(tree, "add", ticket);
	git(tree, "commit", "-q", "-m", "coordinator work");
	const records = readdirSync(join(p.root, ".limen/jobs"));
	const refused = limen(p, ["spawn", `Ticket: ${missing}`], own).stderr;
	assert.ok(refused.includes(`Ticket: ${missing} is not in ${tree} or ${p.root}; commit it on the`), refused);
	assert.deepEqual(readdirSync(join(p.root, ".limen/jobs")), records);
	const child = spawnJob(p, `block\nTicket: \`${ticket}\``, [], own);
	const [childTree, base] = [join(tree, "..", child), git(tree, "rev-parse", "HEAD")];
	const task = `block\nTicket: \`${join(childTree, ticket)}\``;
	const files = ["worktree", "base", "task.md"].map((file) => jobFile(p, child, file));
	assert.deepEqual(files, [childTree, base, task]);
	return [child, childTree];
}
// A continue of a job whose worktree prune took: the worktree is restored before the pointers are checked, so the
// parent's pointer into it and a relative pointer in the follow-up both resolve there (F966). Prune takes it again.
function continuePruned(parent: string, tree: string, follow: string, head: string): string {
	const run = limen(p, ["continue", parent, follow]);
	const id = run.status === 0 ? (run.stdout.trim().split("\n").at(-1) ?? "") : assert.fail(run.stderr);
	const task = `${head}Ticket: ${join(tree, OWN)}`;
	assert.deepEqual([jobFile(p, id, "task.md"), waitJob(p, id)], [task, "failed"]);
	const pruned = limen(p, ["prune"]).stdout;
	assert.ok(pruned.includes(`pruned ${tree} (job `) && !existsSync(tree), pruned);
	return id;
}

test("spawn returns before --prepare; prune keeps live, nested and starting work, drops and explains the rest", async () => {
	// Spawn returns while its job's --prepare still waits on a FIFO.
	const [gate = "", prepared = ""] = ["prepare-gate", "prepared"].map((name) => join(p.parent, name));
	execFileSync("mkfifo", [gate]);
	const half = spawnJob(p, "say half", ["--prepare", `pwd > ${prepared}; cat ${gate} > /dev/null`]);
	await until(p.parent, () => existsSync(prepared) && readFileSync(prepared, "utf8").endsWith("\n"));
	const halfTree = readFileSync(prepared, "utf8").trim();
	const [landed = "", unmerged = "", picked = ""] = ["commit", "commit", "commit"].map((task) => spawnJob(p, task));
	assert.equal([landed, unmerged, picked].map((id) => waitJob(p, id)).join(), "failed,failed,failed");
	const held = jobFile(p, picked, "worktree"); // a process works there (a land check): each prune keeps it (F974)
	const use = spawn("tail", ["-f", join(p.parent, "sink.mjs")], { cwd: held, stdio: "ignore" }); // cleanup ends it
	const blind = limen(p, ["prune"], { env: { PATH: `${p.parent}/home:${p.env.PATH}` } }).stdout; // macOS: no list
	assert.ok(process.platform !== "darwin" || blind.includes(`kept ${held} (job ${picked}): the process list`), blind);
	const lost = spawnJob(p, "say lost", ["--prepare", 'rm -rf "$PWD"']);
	assert.equal(waitJob(p, lost), "failed");
	assert.ok(jobFile(p, lost, "log").includes(`failed: worktree ${jobFile(p, lost, "worktree")} `));
	assert.equal(limen(p, ["ask", "K?", "--ticket", "F001"], { env: { PI_SESSION_ID: "s9" } }).status, 0); // live has it
	const live = spawnJob(p, "block");
	await until(jobDir(p, live), () => jobFile(p, live, "log").includes("prune: removed"));
	const liveTree = jobFile(p, live, "worktree");
	// Another checkout (the live job's worktree) runs its own job; its worktree nests inside this plant's worktree root.
	assert.equal(limen(p, ["init"], { cwd: liveTree }).status, 0);
	// A job folder is no plant (F974): it is not listed, and complain and asks there act on its plant, once.
	const said = run(liveTree, "complain", "c") + run(liveTree, "asks") + readFileSync(`${p.parent}/.limen/projects`);
	assert.match(said, /^appended 1 line to (\S+)\/spec\/\S+\nF001 · .+\n1 open question in the 1 plant .*\n\1\n$/);
	const nested = spawnJob(p, "block", [], { cwd: liveTree });
	const nestedDir = join(liveTree, ".limen/jobs", nested);
	const nestedTree = readFileSync(join(nestedDir, "worktree"), "utf8").trim();
	await until(nestedDir, () => readFileSync(join(nestedDir, "log"), "utf8").includes("prune: removed"));
	// With its job's environment the same worktree answers to the plant: a child goes in the plant's root, at its HEAD.
	const own = { cwd: liveTree, env: { LIMEN_JOB: "1", LIMEN_JOB_ID: live, LIMEN_CONTEXT_ROOT: p.root } };
	const [child = "", childTree = ""] = await privateChild(live, own);
	await until(jobDir(p, child), () => jobFile(p, child, "log").includes("prune: removed"));
	// Records with a worktree and no state, their spawner alive (this test) or long gone; one running, its process gone.
	const [stale, starting, gone] = ["2000-01-stale-aaaaaaaa", "2000-01-starting-aaaaaaaa", "2000-01-gone-aaaaaaaa"];
	for (const id of [stale, starting, gone]) {
		await mkdir(jobDir(p, id));
		await writeFile(join(jobDir(p, id), "started-at"), "2000-01-01T00:00:00.000Z\n");
		await writeFile(join(jobDir(p, id), "starting"), `${id === starting ? process.pid : ""}\n`);
		await writeFile(join(jobDir(p, id), "worktree"), `${join(halfTree, "..", id)}\n`);
		git(p.root, "worktree", "add", "-q", "--detach", join(halfTree, "..", id), "HEAD");
	}
	await writeFile(join(jobDir(p, gone), "state"), "running\n");
	git(p.root, "worktree", "add", "-q", "--detach", join(liveTree, "tmp/scratch"), "HEAD"); // the live job's own
	const pruned = limen(p, ["prune"]);
	assert.match(pruned.stdout, new RegExp(`pruned .*/${stale} \\(job ${stale}\\): its record never got a state`));
	assert.ok(pruned.stdout.includes(`kept ${held} (job ${picked}): process ${use.pid} works in it\n`), pruned.stdout);
	const dropped = [...[landed, unmerged].map((id) => jobFile(p, id, "worktree")), jobDir(p, stale)];
	const others = [...[starting, gone].map((id) => join(halfTree, "..", id)), join(liveTree, "tmp/scratch"), held];
	const kept = [liveTree, nestedTree, halfTree, jobDir(p, half), nestedDir, ...others];
	assert.deepEqual([...dropped.filter(existsSync), ...kept.filter((path) => !existsSync(path))], [], "wrong prune");
	await Promise.all([writeFile(gate, "go\n"), release(nestedDir)]);
	assert.deepEqual([waitJob(p, half), waitJob(p, nested, { cwd: liveTree })], ["failed", "failed"]);
	const calls = [`jobs ${child}`, `steer ${child} hi`, `stop ${child} s9`, `wait ${child}`];
	assert.equal(calls.map((args) => limen(p, args.split(" "), own).status).join(), "0,0,0,0");
	assert.match(limen(p, ["land", child], own).stderr, /is stopped; land requires a done job/);
	await new Promise((resolve) => use.once("exit", resolve).kill());
	const hour = limen(p, ["prune"], { env: { LIMEN_PRUNE_QUIET_MS: "3600000" } }).stdout; // its last hour keeps it
	assert.match(hour, new RegExp(`kept ${held} \\(job ${picked}\\): \\S+ changed within the last 60 min\n`));
	assert.ok(limen(p, ["prune"], own).stdout.includes(`pruned ${childTree} (job ${child})`) && !existsSync(held));
	const first = continuePruned(child, childTree, "say one", "say one\n\n");
	continuePruned(first, childTree, `say two\nTicket: ${OWN}`, "say two\n");
	const [landedRef, pickedRef] = [jobFile(p, landed, "branch"), jobFile(p, picked, "branch")];
	git(p.root, "merge", "-q", "--no-edit", landedRef);
	git(p.root, "cherry-pick", pickedRef);
	// The patch walk cannot read a blob: retire fails with Git's message instead of retiring nothing.
	const blob = git(p.root, "diff-tree", "--no-commit-id", "-r", jobFile(p, unmerged, "branch")).split(" ")[3] ?? "";
	const object = join(p.root, ".git/objects", blob.slice(0, 2), blob.slice(2));
	const failed = await rename(object, `${object}.gone`).then(() => limen(p, ["prune", "--retire"]));
	await rename(`${object}.gone`, object);
	assert.deepEqual([failed.status, failed.stderr.includes(`unable to read ${blob}`)], [1, true], failed.stderr);
	// The dry run removes nothing: the real run after it retires and deletes exactly what it counted.
	const dry = limen(p, ["prune", "--retire", "--dry-run"]).stdout;
	const [, jobs, branches] = /retire (\d+) job records, delete (\d+) landed branches, keep 0 /.exec(dry) ?? [];
	assert.equal(limen(p, ["prune", "--retire"]).stdout, `retired ${jobs} jobs\ndeleted ${branches} landed branches\n`);
	const left = [landed, picked, unmerged, live].map((id) => existsSync(jobDir(p, id)));
	assert.equal(`${left}|${git(p.root, "branch", "--list", landedRef, pickedRef)}`, "false,false,true,true|");
	assert.equal(await release(jobDir(p, live)).then(() => waitJob(p, live)), "failed");
});

test("the armed automatic retire pass takes old ended records whose branch landed or is gone, and once only (F977)", async () => {
	await rm(join(p.root, ".limen/retire-armed"), { force: true }); // the manual retire above armed this plant
	const [unlanded, old, g9] = [spawnJob(p, "commit"), "2000-01-01T00:00:00.000Z", join(p.root, ".limen/groups/g9")];
	const names = ["gone", "landed", "fresh", "running", "member"].map((name) => `2000-02-${name}-aaaaaaaa`);
	const [gone = "", landed = "", fresh = "", running = "", member = ""] = names;
	git(p.root, "branch", `limen/${landed}`, "HEAD");
	await mkdir(g9, { recursive: true });
	await writeFile(`${g9}/run.json`, JSON.stringify({ members: [{ id: member }], closed: false }));
	for (const id of names) {
		const [state, ended] = [id === running ? "running" : "done", id === fresh ? new Date().toISOString() : old];
		const files = { state, "finished-at": ended, branch: `limen/${id}`, group: id === member ? "g9" : "" };
		await mkdir(jobDir(p, id));
		await Promise.all(Object.entries(files).map(([name, value]) => writeFile(join(jobDir(p, id), name), `${value}\n`)));
	}
	await writeFile(join(jobDir(p, unlanded), "finished-at"), `${waitJob(p, unlanded) && old}\n`);
	const pass = async () => {
		const id = await rm(join(p.root, ".limen/last-retire"), { force: true }).then(() => spawnJob(p, "say pass"));
		await until(jobDir(p, id), () => /retire: (retired|nothing|not armed)/.test(jobFile(p, id, "log")));
		return jobFile(p, id, "log");
	};
	assert.match(await pass(), /retire: not armed: run limen prune --retire once to start the 14 d retire/);
	await writeFile(join(p.root, ".limen/retire-armed"), "");
	assert.match(await pass(), RegExp(`retired 2 records ended over 14 d .* branches: ${gone} ${landed} \\(`));
	const left = [...names, unlanded].filter((id) => existsSync(jobDir(p, id)));
	const branch = git(p.root, "branch", "--list", `limen/${landed}`);
	assert.deepEqual([...left, jobFile(p, running, "state"), branch], [fresh, running, member, unlanded, "running", ""]);
	assert.match(await pass(), /retire: nothing to retire: no done, failed or stopped record outside an open group/);
});

test("a killed wrapper is reaped at once and a stopped job leaves no escaped child; each wakes the coordinator once", async () => {
	const env = { PI_SESSION_ID: "s9-coordinator" };
	const killed = spawnJob(p, "block", [], { env });
	await until(jobDir(p, killed), () => existsSync(join(jobDir(p, killed), "fake-blocked-1")));
	const pid = Number(jobFile(p, killed, "pid"));
	assert.ok(pid > 0, "the wrapper recorded its pid");
	process.kill(pid, "SIGKILL");
	// A young job: only the product's dead-pid confirmation window applies, never the startup grace.
	const listed = limen(p, ["jobs", killed], { env: { LIMEN_REAP_CONFIRM_MS: "1" } });
	assert.deepEqual([listed.status, jobFile(p, killed, "state")], [0, "failed"], listed.stderr);
	await release(jobDir(p, killed));
	const stopped = spawnJob(p, "orphan\nblock", [], { env });
	await until(jobDir(p, stopped), () => existsSync(join(jobDir(p, stopped), "fake-blocked-1")));
	const orphan = Number(jobFile(p, stopped, "fake-orphan"));
	assert.ok(alive(orphan), "the orphan escaped into its own process group and runs");
	const stop = limen(p, ["stop", stopped, "s9"]);
	assert.deepEqual([stop.status, jobFile(p, stopped, "state")], [0, "stopped"], stop.stderr);
	assert.ok(!alive(orphan) || jobFile(p, stopped, "cleanup").includes(`${orphan} `), `orphan ${orphan} survived stop`);
	const [coordinator, copy] = [join(p.parent, "coordinator"), join(p.parent, "package")];
	await Promise.all([mkdir(copy), mkdir(coordinator).then(() => writeFile(join(coordinator, "task.md"), "block\n"))]);
	// The session runs a copy of the package whose code changes after it loads: one wake of three says so (F974). While a
	// folder of it cannot be read, a wake comes without the line and does not fail.
	execFileSync("cp", ["-R", ...["hook", "src", "templates", "package.json"].map((name) => join(PACKAGE, name)), copy]);
	await Promise.all([utimes(`${copy}/src/main.ts`, 0, 2e9), mkdir(`${copy}/src/locked`, { mode: 0 })]);
	const args = ["--extension", `${copy}/hook/wake.ts`, "--session-dir", `${coordinator}/s`, `@${coordinator}/task.md`];
	const session = spawn(join(p.bin, "pi"), args, { cwd: p.root, env: { ...p.env, ...env }, stdio: "ignore" });
	await until(coordinator, () => wakes(coordinator, stopped) > 0).then(() => chmod(`${copy}/src/locked`, 0o755));
	// A later job's wake orders the count: a duplicate for either earlier job would have arrived before it.
	const last = spawnJob(p, "say last", [], { env });
	assert.equal(waitJob(p, last), "failed");
	await until(coordinator, () => wakes(coordinator, last) > 0);
	const told = engineEvents(coordinator).filter((entry) => entry.text?.startsWith("[limen] Limen changed")).length;
	assert.deepEqual([wakes(coordinator, killed), wakes(coordinator, stopped), told], [1, 1, 1]);
	await release(coordinator);
	await new Promise((resolve) => session.once("exit", resolve));
});

test("seat registrations survive a dead-owner registry lock under contention", async () => {
	const [registry, lock] = [join(p.parent, ".limen/projects"), join(p.parent, ".limen/projects.lock")];
	const [gate, ready, barrier] = [`${p.parent}/registry-gate`, `${p.parent}/registry-ready`, `${p.parent}/barrier.mjs`];
	const projects = Array.from({ length: 40 }, (_, index) => join(p.parent, `seat-${index}`));
	const [linked, stale] = [join(p.parent, "linked"), join(p.parent, ".repo-limen-worktrees/stale")];
	await Promise.all([...projects, ready, stale].map((dir) => mkdir(dir, { recursive: true })));
	git(p.root, "worktree", "add", "-q", "--detach", linked, "HEAD"); // hand-made: it stays; stale goes (F974)
	await writeFile(registry, `${p.root}\n${join(p.parent, "gone-one")}\n${linked}\n${stale}\n`);
	// A lock whose owner died long ago: a pid no process holds, an mtime far past any freshness window, and the marker of
	// a reclaimer that died mid-claim inside it.
	await mkdir(lock);
	await Promise.all([writeFile(join(lock, "owner"), "999999999\n"), writeFile(join(lock, "reclaimer"), "999999998.0")]);
	await utimes(lock, new Date(0), new Date(0));
	execFileSync("mkfifo", [gate]);
	// Each process pauses at its first registry touch, so every one meets the dead lock together; one write releases all.
	const source = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; let waited = false;
for (const name of ["existsSync", "mkdirSync"]) { const original = fs[name]; fs[name] = (path, ...rest) => {
	if (!waited && String(path).startsWith(${JSON.stringify(registry)})) { waited = true;
		fs.writeFileSync(${JSON.stringify(ready)} + "/" + process.pid, "");
		const fd = fs.openSync(${JSON.stringify(gate)}, "r"); fs.readSync(fd, Buffer.alloc(1)); fs.closeSync(fd); }
	return original(path, ...rest); }; }
syncBuiltinESMExports();\n`;
	await writeFile(barrier, source);
	const [hold, env] = [openSync(gate, "r+"), { NODE_OPTIONS: `${p.env.NODE_OPTIONS} --import=${barrier}` }];
	const children = [
		...projects.map((project) => start(p, ["workspace", "init"], { cwd: project, env })),
		...Array.from({ length: 8 }, () => start(p, ["sweep"], { env })),
	];
	// A child that fails before its first registry touch never reaches the barrier; count it so the wait still ends.
	const arrived = () => readdirSync(ready).length + children.filter(({ child }) => child.exitCode !== null).length;
	await until(ready, () => arrived() >= children.length);
	writeSync(hold, "x".repeat(children.length));
	const results = await Promise.all(children.map((child) => child.done));
	closeSync(hold);
	const broken = results.filter((result) => result.status !== 0 || /ENOTEMPTY/.test(result.stdout + result.stderr));
	assert.deepEqual(broken, []);
	assert.deepEqual(new Set(readFileSync(registry, "utf8").trim().split("\n")), new Set([p.root, linked, ...projects]));
});
