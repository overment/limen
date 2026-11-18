// U14: the task note shows at a job's first prompt, keeps its first version, logs each change, and is checked once.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import limenCommunication from "../hook/communication.ts";
import limenFinish from "../hook/finish.ts";
import { coordinatorStep } from "../src/integrations/coordinator-signal.ts";
import { noteCheckOpen, noteSteer } from "../src/job/task-note.ts";
import { git, LIMEN, repository } from "./plant.ts";

type Result = { message?: { content: string }; entries?: { content: string }[]; content: { text: string }[] };
type Hook = (...args: unknown[]) => Result | undefined;
const cases = Object.entries({
	"mkdir a b && cd . && CI=1 npm test 0 -- x > a/one.log && true > a/two.log && true > b/two.log": "",
	"printf '%s\\n' 'npm test 1'": "no shell call names it as a command",
	"false && npm test 2": "its shell call did not end with exit 0",
	"false && npm test 3; true": "its shell call holds `;`",
	"if true; then exit 0; fi; npm test 4": "its shell call holds `if`",
	"true && 'exit' 0 && npm test 5": "its shell call holds `'exit'`",
	"! PATH=/x npm test 6": "its shell call holds `!`",
	"PATH=/x npm test 7 | cat": "a `|` follows it and hides its exit status",
	"npm test 8": "no shell call names it as a command", // a tool that is not a shell records it
	"npm test 9": "its shell call did not end with exit 0", // the only result answers another call
});
function load(hook: (pi: never) => void) {
	const handlers = new Map<string, Hook>();
	hook({
		on: handlers.set.bind(handlers),
		registerTool: (t: { execute: Hook }) => handlers.set("finish", t.execute),
	} as never);
	const end = async (handoff: string) => (await handlers.get("finish")?.("t", { handoff }, 0, 0, {}))?.content[0]?.text;
	return { call: (name: string, ...args: unknown[]) => handlers.get(name)?.(...args), end, handlers };
}

test("a job's note shows once, keeps its first version, logs changes, and is checked once before the finish", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "u14-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const [job, reminders] = [join(root, ".limen/jobs/j1"), join(root, ".agents/limen/reminders.md")];
	await Promise.all([join(job, "session"), join(root, ".agents/limen")].map((dir) => mkdir(dir, { recursive: true })));
	await Promise.all([writeFile(join(job, "log"), ""), writeFile(reminders, " \n")]);
	Object.assign(process.env, { LIMEN_JOB: "1", LIMEN_CONTEXT_ROOT: root, LIMEN_JOB_ID: "j1", LIMEN_HOSTED: "0" });
	const hook = load(limenCommunication);
	const prompt = (pi = hook) => pi.call("before_agent_start", {}, { cwd: root })?.message?.content ?? "";
	const first = prompt();
	assert.ok(first.includes(`${job}/note.md, or write it if there is none.\nWrite a plan`) && !/🔴|🟡|⚪/.test(first));
	assert.match(first, /\n- Done means: .*\n- Easy to miss: .*\n- Not proven yet: .*\nRead an existing note [^\n]*$/s);
	for (const text of ["- a.", "- a.", "- a.\nChanged: b. Reason: c."]) {
		await writeFile(join(job, "note.md"), text);
		hook.call("tool_result", { toolName: "bash", content: [] }, { cwd: root });
	}
	assert.equal(await readFile(join(job, "note.first.md"), "utf8"), "- a.");
	assert.equal((await readFile(join(job, "log"), "utf8")).split("] note changed\n").length, 3);
	await writeFile(reminders, "- R.\n");
	const follow = "Follow each binding reminder. Do not copy them into the note.";
	assert.ok(prompt(load(limenCommunication)).endsWith(`(${reminders}):\n- R.\n${follow}`));
	const proof = `evidence.\nAt the end, proof is a file, or a command from one bash call that exited 0 and joined its commands only with &&; save each long check to a log file when you run it. Each proven line names its own evidence in backticks as a full path or a command: no short folder name, no "…", no "the logs above".\nKeep each check`;
	assert.equal([first, prompt(), prompt(load(limenCommunication))].map((p) => p.split(proof).length).join(), "2,1,2");
	assert.match(noteSteer(job), /old line and append "Changed: .*Seen pointers\. .*\nIf a reminder changes, .*file\.$/);
	// Detached: a run that ends without finish gets the check as one more turn, once; finish then ends the job.
	const detached = load(limenFinish);
	const ask = detached.call("agent_before_settle", { outcome: "completed", entries: [] })?.entries?.[0]?.content ?? "";
	assert.match(ask, /^\[limen\] Your note now:\n- a\.\nChanged: b\. Reason: c\.\nYour note at the start:\n- a\.\n/);
	assert.match(ask, /reminders:\n- R\.\nCompare .*\nReport each binding .*\n\[limen\] Before .*`limen complain /s);
	assert.equal(detached.call("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
	assert.equal(await detached.end("handoff"), "done");
	// Hosted: the first finish answers with the check and ends nothing; a missing note is rebuilt from the task.
	process.env.LIMEN_HOSTED = "1";
	await Promise.all([rm(join(job, "note.md")), rm(reminders)]);
	const hosted = load(limenFinish);
	assert.equal(hosted.handlers.has("agent_before_settle") || hosted.handlers.has("session_stop"), false);
	const rebuild = (await hosted.end("early")) ?? "";
	assert.ok(rebuild.startsWith(`[limen] No note exists in ${job}/note.md. Read ${job}/task.md and reconstruct`));
	assert.match(rebuild, /\nCompare .*\nGive .*\nDo not repeat .*\n(?:.*\n){4}Then call finish again\. .*$/);
	assert.deepEqual([await readFile(join(job, "result"), "utf8"), await hosted.end("final")], ["handoff\n", "done"]);
	assert.equal((await readFile(join(job, "log"), "utf8")).split("] note check sent\n").length, 3);
	// A sent check left unanswered is open. A proven command counts only from a bash call that a real shell ended with
	// exit 0, joined by `&&` alone, with no pipe after it. The `npm` stub records each run it really made.
	assert.deepEqual(noteCheckOpen(job), ["Note check: missing from the final message"]);
	await writeFile(join(root, "npm"), '#!/bin/sh\necho "$*" >> "$0.ran"\n', { mode: 0o755 });
	const records = cases.flatMap(([command], id) => {
		const name = id === 8 ? "eval" : "bash";
		const exit = id < 8 ? spawnSync("bash", ["-c", command], { cwd: root, env: { PATH: `${root}:/bin` } }).status : 0;
		const call = { content: [{ type: "toolCall", id: `${id}`, name, arguments: { command } }] };
		return [call, { role: "toolResult", toolCallId: id === 9 ? "x" : `${id}`, toolName: name, isError: exit !== 0 }];
	});
	await writeFile(join(job, "session/a.jsonl"), records.map((message) => JSON.stringify({ message })).join("\n"));
	const open = (result: string) => writeFile(join(job, "result"), result).then(() => noteCheckOpen(job));
	const named = cases.map((_, id) => `- C${id}: proven. \`npm test ${id}\`\n`).join("");
	const proven = "- **A: proven.** `npm test 0`\n- B: proven `log:2`\n- C: proven\n  `note.first.md`\n- R: followed";
	const gap = (id: number, why: string) => `C${id}: not proven. Limen: no proof that \`npm test ${id}\` ran (${why})`;
	const gaps = cases.flatMap(([, why], id) => (why ? [`${gap(id, why)}, and no such file`] : []));
	await repository(root); // F973: a commit the job's branch adds, or a shortened path to one file the job wrote.
	const base = git(root, "rev-parse", "HEAD");
	const other = `${base.slice(0, 10)}\` \`${git(root, "commit-tree", "-m", "x", "HEAD^{tree}")}`; // neither is the job's
	const held = git(root, "commit", "-q", "--allow-empty", "-m", "job") + git(root, "rev-parse", "--short=10", "HEAD");
	spawnSync("sh", ["-c", "mkdir -p tmp/evidence/j2 && touch tmp/evidence/j2/no.log"], { cwd: root }); // another job's
	spawnSync("sh", ["-c", 'cd "$0" && echo "$1" > worktree && echo main > branch && echo "$2" > base', job, root, base]);
	const short = `- G: proven \`${held}\`\n- H: proven \`EV/one.log:3\`\n- I: proven \`${other}\`\n- J: proven \`EV/two.log\``;
	const result = `## Note check\n${named}- E: proven, trust me\n${proven}\n${short}\n- K: proven \`…/no.log\`\n# Next\n- D: not proven`;
	const items = await open(result);
	assert.deepEqual(items.slice(0, -3), [...gaps, "E: not proven. Limen: it names no command or file in backticks"]);
	assert.match(items.slice(-3).join(), /^I: .+ran \(no shell .+,J: .+two\.log` matches 2 files .+,K: .+no file that/);
	assert.equal(await readFile(join(root, "npm.ran"), "utf8"), "test 0 -- x\n");
	assert.deepEqual(await open("**Note check**\nAll proven."), ['Note check: no line reads "<check>: <mark>"']);
});

test("a coordinator's step waits for its last job; limen complain lines stay whole with 20 parallel writers", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "u14-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, ".limen/jobs/j1/notify/subscribers/s1"), { recursive: true });
	await writeFile(join(root, ".limen/jobs/j1/state"), "running");
	assert.equal(coordinatorStep(root, "s1", ""), undefined);
	await writeFile(join(root, ".limen/jobs/j1/state"), "done");
	assert.match(coordinatorStep(root, "s1", "") ?? "", /^\[limen\] Before you end, .*`limen complain .*\nThen end/s);
	// Each writer runs outside the plant and writes to the plant root; a line break becomes a space.
	const env = { ...process.env, LIMEN_CONTEXT_ROOT: root, PI_SESSION_ID: "s1" };
	const writers = Array.from({ length: 20 }, () => spawn(LIMEN, ["complain", "A  b,\nc."], { cwd: tmpdir(), env }));
	await Promise.all(writers.map((child) => new Promise((done) => child.on("exit", done))));
	const line = `- \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d ${Intl.DateTimeFormat().resolvedOptions().timeZone} · session s1 · #limen #u14-\\S+ · A b, c\\.`;
	const text = await readFile(join(root, "spec/complain.md"), "utf8");
	assert.match(text, new RegExp(`^# Complaints\n(?:${line}\n){20}$`));
	assert.equal(spawnSync(LIMEN, ["complain", "C."], { env: { ...env, PI_SESSION_ID: "" } }).status, 1);
	assert.equal(await readFile(join(root, "spec/complain.md"), "utf8"), text, "no session id writes nothing");
});
