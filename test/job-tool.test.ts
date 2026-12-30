import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { jobTool } from "../extension/job-tool.ts";
import { openJobs } from "../extension/jobs.ts";
import { shellQuoted } from "../extension/sandbox-plan.ts";
import { TEST_THAT_STARTS_PROCESSES, until } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

type Params = Readonly<Record<string, unknown>>;

const LOOK_OFTEN_MS = 20;

const endsOnlyItsOwnCommand = (command: string, log: string) =>
	[
		`exec 3<&0 </dev/null >${shellQuoted(log)} 2>&1`,
		`/bin/bash -c ${shellQuoted(command)} 3<&- &`,
		"job=$!",
		'{ read -r _ <&3; kill -KILL "$job"; } &',
		'wait "$job"',
		"status=$?",
		'exec 2>/dev/null; kill -KILL "$!"',
		'exit "$status"',
	].join("\n");

function aSessionWithJobs({ shellFormOf = endsOnlyItsOwnCommand, mostSecondsOfACall = 300 } = {}) {
	const base = realpathSync(tempFolderOfATest("limen-jobs-"));
	const [cwd, logs] = [join(base, "code"), join(base, "tmp")];
	mkdirSync(cwd);
	mkdirSync(logs);
	const jobs = openJobs({ shellFormOf, cwd, environment: { HOME: base, PATH: process.env.PATH ?? "" }, logs });
	after(async () => {
		jobs.askAllToEnd();
		await Promise.all(jobs.all().map((job) => job.ended));
	});
	const tool = jobTool(jobs, mostSecondsOfACall, LOOK_OFTEN_MS);
	const updates: unknown[] = [];
	const call = async (params: Params, signal?: AbortSignal) => {
		const answer = await tool.execute("id", params, signal, (update: unknown) => updates.push(update), {});
		return answer.content.map(({ text }) => text).join("\n");
	};
	return { base, cwd, logs, jobs, tool, call, updates };
}

const goesOnWhenThereIs = (file: string) => `until [ -e ${file} ]; do sleep 0.02; done`;

test(
	"a run starts a job, works on while it runs, reads its recent output and sees its end with the exit code",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { cwd, logs, call } = aSessionWithJobs();
		const command = `echo first; ${goesOnWhenThereIs("go")}; echo last >&2; exit 3`;
		const started = await call({ action: "start", command });
		assert.match(started, /^Job 1 still runs after \d+ s: echo first/);
		assert.ok(
			started.endsWith(`All of its output, for the shell: ${join(logs, "job-1.log")}\nThe end of its output:\nfirst`),
			started,
		);
		writeFileSync(join(cwd, "go"), "");
		const ended = await call({ action: "check", job: 1, wait_seconds: 60 });
		assert.match(ended, /^Job 1 ended with exit code 3 after \d+ s: /);
		assert.ok(ended.endsWith("The end of its output:\nfirst\nlast"), ended);
	},
);

test(
	"a wait for a job that still writes gives the engine an update to write for its new output, and none for a silent job",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { cwd, call, updates } = aSessionWithJobs();
		await call({ action: "start", command: goesOnWhenThereIs("go"), wait_seconds: 0 });
		await call({ action: "check", job: 1, wait_seconds: 0.2 });
		assert.deepEqual(updates, []);
		await call({ action: "start", command: `while [ ! -e go ]; do echo line; sleep 0.02; done`, wait_seconds: 0 });
		const waits = call({ action: "check", job: 2, wait_seconds: 60 });
		await until(() => updates.length > 2, "the wait reports new output more than once");
		assert.deepEqual(updates[0], { content: [{ type: "text", text: "Job 2 wrote output." }], details: {} });
		writeFileSync(join(cwd, "go"), "");
		assert.match(await waits, /^Job 2 ended with exit code 0 /);
	},
);

test(
	"a stop ends a job, a list names each job, and the end of the session ends the rest",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { jobs, call } = aSessionWithJobs();
		assert.equal(await call({ action: "check" }), "This run has started no job.");
		await call({ action: "start", command: "sleep 600", wait_seconds: 0 });
		await call({ action: "start", command: "sleep 601", wait_seconds: 0 });
		assert.match(await call({ action: "stop", job: 1 }), /^Job 1 was stopped after \d+ s: sleep 600\n/);
		assert.match(await call({ action: "stop", job: 1 }), /^Job 1 was stopped after /);
		const list = /^Job 1 was stopped after \d+ s: sleep 600\nJob 2 still runs after \d+ s: sleep 601$/;
		assert.match(await call({ action: "check" }), list);
		for (const params of [{ action: "stop" }, { action: "check", job: 3 }]) {
			assert.match(await call(params), /^No such job\.\nJob 1 was stopped/);
		}
		jobs.askAllToEnd();
		await jobs.all()[1]?.ended;
		assert.match(await call({ action: "check", job: 2 }), /^Job 2 was stopped after /);
	},
);

test("a wait ends when the caller cancels it", TEST_THAT_STARTS_PROCESSES, async () => {
	const { call } = aSessionWithJobs();
	await call({ action: "start", command: "sleep 600", wait_seconds: 0 });
	const caller = new AbortController();
	const waits = call({ action: "check", job: 1, wait_seconds: 300 }, caller.signal);
	caller.abort();
	assert.match(await waits, /^Job 1 still runs /);
});

test(
	"a check shows only the end of a long output, from the start of a line, with no code for a terminal",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { call } = aSessionWithJobs();
		const command = String.raw`for i in {1..3000}; do echo "line $i"; done; printf '\033[31mred\033[0m\n'`;
		const said = await call({ action: "start", command, wait_seconds: 60 });
		const [first = "", ...rest] = said.split("The end of its output:\n")[1]?.split("\n") ?? [];
		assert.match(first, /^line \d+$/);
		assert.deepEqual(rest.slice(-2), ["line 3000", "red"]);
		assert.ok(Buffer.byteLength([first, ...rest].join("\n")) <= 8192);
	},
);

test(
	"a check reads no file behind a link that a command put in place of the output",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { base, logs, call } = aSessionWithJobs();
		writeFileSync(join(base, "secret.txt"), "decoy secret\n");
		await call({ action: "start", command: "echo hello", wait_seconds: 60 });
		rmSync(join(logs, "job-1.log"));
		symlinkSync(join(base, "secret.txt"), join(logs, "job-1.log"));
		const said = await call({ action: "check", job: 1 });
		assert.match(said, /Its output cannot be read: .* has a symbolic link on its path/);
		assert.doesNotMatch(said, /decoy secret/);
	},
);

test("a job that its sandbox does not start says why", TEST_THAT_STARTS_PROCESSES, async () => {
	const { call } = aSessionWithJobs({ shellFormOf: () => "echo 'bwrap: no namespace here' >&2; exit 1" });
	const said = await call({ action: "start", command: "npm test", wait_seconds: 60 });
	assert.match(said, /^Job 1 ended with exit code 1 .*\n.*\nThe start of the job said: bwrap: no namespace here\n/);
	assert.match(await call({ action: "start", command: " " }), /^No job started: `start` needs a `command`\.$/);
});

test("one wait is never longer than a call of the provider may be", () => {
	const longestWaitOf = (mostSecondsOfACall: number) => {
		const { parameters } = aSessionWithJobs({ mostSecondsOfACall }).tool;
		return (parameters as { properties: { wait_seconds: { maximum: number } } }).properties.wait_seconds.maximum;
	};
	assert.deepEqual([longestWaitOf(150), longestWaitOf(1800)], [150, 300]);
});
