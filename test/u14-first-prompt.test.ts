// U14: a job's first prompt carries the project reminders and the complaint step, and one `finish` call ends a job.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import limenCommunication from "../hook/communication.ts";
import limenFinish from "../hook/finish.ts";
import { coordinatorStep } from "../src/integrations/coordinator-signal.ts";
import { LIMEN } from "./plant.ts";

type Result = { message?: { content: string }; entries?: { content: string }[]; content: { text: string }[] };
type Hook = (...args: unknown[]) => Result | undefined;
function load(hook: (pi: never) => void) {
	const handlers = new Map<string, Hook>();
	hook({
		on: handlers.set.bind(handlers),
		registerTool: (t: { execute: Hook }) => handlers.set("finish", t.execute),
	} as never);
	const end = async (handoff: string) => (await handlers.get("finish")?.("t", { handoff }, 0, 0, {}))?.content[0]?.text;
	return { call: (name: string, ...args: unknown[]) => handlers.get(name)?.(...args), end, handlers };
}

test("a job's first prompt carries the reminders and the complaint step once; a run without finish is asked once, and one finish call ends the job", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "u14-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const [job, reminders] = [join(root, ".limen/jobs/j1"), join(root, ".agents/limen/reminders.md")];
	await Promise.all([job, join(root, ".agents/limen")].map((dir) => mkdir(dir, { recursive: true })));
	await Promise.all([writeFile(join(job, "log"), ""), writeFile(reminders, " \n")]);
	Object.assign(process.env, { LIMEN_JOB: "1", LIMEN_CONTEXT_ROOT: root, LIMEN_JOB_ID: "j1", LIMEN_HOSTED: "0" });
	const hook = load(limenCommunication);
	const prompt = (pi = hook) => pi.call("before_agent_start", {}, { cwd: root })?.message?.content ?? "";
	const step = "[limen] Before you end, decide if you have a real complaint ";
	const first = prompt();
	assert.match(
		first,
		/\n\n\[limen\] Before you end, .*`limen complain .*\nDo not mention this step in your final message\.$/s,
	);
	assert.ok(!first.includes("Project reminders") && !first.includes("note.md") && !/🔴|🟡|⚪/.test(first));
	await writeFile(reminders, "- R.\n");
	const again = prompt(load(limenCommunication));
	assert.ok(
		again.includes(`\n\n[limen] Project reminders (${reminders}):\n- R.\nFollow each binding reminder.\n${step}`),
	);
	assert.equal([first, prompt(), again].map((text) => text.split(step).length).join(), "2,1,2");
	// Detached: a run that ends without finish gets one turn that asks for it, once; finish then ends the job.
	const detached = load(limenFinish);
	const settle = (pi = detached) => pi.call("agent_before_settle", { outcome: "completed", entries: [] });
	assert.equal(settle()?.entries?.[0]?.content, "[limen] Call finish now; its handoff is your whole final message.");
	assert.equal(settle(), undefined);
	assert.equal(await detached.end("handoff"), "done");
	assert.equal((await readFile(join(job, "log"), "utf8")).split("] asked for finish\n").length, 2);
	// The first finish call records the handoff and the receipt, whatever the handoff says; no ask follows it.
	await rm(join(job, "session-ended"));
	const direct = load(limenFinish);
	assert.equal(await direct.end("Hold: not proven."), "done");
	assert.equal(settle(direct), undefined);
	assert.equal(await readFile(join(job, "result"), "utf8"), "Hold: not proven.\n");
	assert.match(await readFile(join(job, "session-ended"), "utf8"), /^\d{4}-/);
	// Hosted: a run ends at each owner message, so the hook asks for nothing.
	process.env.LIMEN_HOSTED = "1";
	const hosted = load(limenFinish);
	assert.equal(hosted.handlers.has("agent_before_settle") || hosted.handlers.has("session_stop"), false);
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
