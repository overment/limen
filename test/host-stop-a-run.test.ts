import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OVER_FILE } from "../extension/record.ts";
import { endTheLocalRunWithNoPush } from "../host/act-run.ts";
import type { LocalRunHere } from "../host/machine.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { TEST_THAT_STARTS_PROCESSES, until } from "./session.ts";

const RUN = "alpha-7-builder-1";
const NOW = Date.parse("2026-12-11T12:00:00Z");
const SAYS_THAT_IT_RUNS = "runs";
const SAYS_THAT_IT_GOT_SIGTERM = "got SIGTERM";
const LIVES_ON = "setInterval(() => {}, 1000);";
const ENGINE_THAT_ENDS_ON_SIGTERM = `process.stdout.write("${SAYS_THAT_IT_RUNS}\\n"); ${LIVES_ON}`;
const ENGINE_THAT_IGNORES_SIGTERM = `process.on("SIGTERM", () => process.stdout.write("${SAYS_THAT_IT_GOT_SIGTERM}\\n")); ${ENGINE_THAT_ENDS_ON_SIGTERM}`;
const SHORT_WAIT_AFTER_SIGTERM_MS = 300;
const WAIT_THAT_FAILS_THE_TEST_WHEN_IT_IS_WAITED_OUT_MS = 30_000;

type EngineOfTheTest = {
	readonly pid: number;
	readonly output: () => string;
	readonly endedBy: () => Promise<NodeJS.Signals | null>;
	readonly process: ChildProcess;
};

async function engineThatRuns(script: string): Promise<EngineOfTheTest> {
	const engine = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
	let output = "";
	let ended = false;
	let signalOfTheEnd: NodeJS.Signals | null = null;
	engine.on("exit", (_code, signal) => {
		ended = true;
		signalOfTheEnd = signal;
	});
	const endedBy = async () => {
		await until(() => ended, "the engine of the test ends");
		return signalOfTheEnd;
	};
	await new Promise<void>((resolve) => {
		engine.stdout.on("data", (chunk) => {
			output += String(chunk);
			if (output.includes(SAYS_THAT_IT_RUNS)) {
				resolve();
			}
		});
	});
	return { pid: engine.pid ?? 0, output: () => output, endedBy, process: engine };
}

function localRunOf(pid: number): LocalRunHere {
	const { folder } = createRunFolder(mkdtempSync(join(tmpdir(), "limen-stop-")), RUN);
	const facts = {
		repository: "octo/alpha",
		issue: 7,
		run: RUN,
		attempt: 1,
		pid,
		branch: "run/7",
		defaultBranch: "main",
		base: "a".repeat(40),
		pushed: "a".repeat(40),
		branchOnRemote: false,
		started: NOW,
		model: "fake/fake-model off",
		sandbox: "none",
	};
	return { folder, facts, processAlive: true, hasResult: false, lastOutputAt: NOW, notesGot: 0 };
}

test(
	"the stop of a local run whose engine ignores SIGTERM: the engine gets SIGTERM, lives through the wait, and ends on SIGKILL; the line says so, and the record holds over",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const engine = await engineThatRuns(ENGINE_THAT_IGNORES_SIGTERM);
		const local = localRunOf(engine.pid);
		try {
			const line = endTheLocalRunWithNoPush(local, NOW, SHORT_WAIT_AFTER_SIGTERM_MS);
			const killed = `; sent SIGKILL to the engine process ${engine.pid}: it still ran ${SHORT_WAIT_AFTER_SIGTERM_MS} ms after SIGTERM`;
			const over = `; the local run is over with no push, and its folder stays in ${local.folder.root}`;
			assert.ok(line.startsWith(`${killed}${over}`), line);
			assert.equal(await engine.endedBy(), "SIGKILL");
			assert.ok(engine.output().includes(SAYS_THAT_IT_GOT_SIGTERM), engine.output());
			assert.ok(existsSync(join(local.folder.record, OVER_FILE)));
		} finally {
			engine.process.kill("SIGKILL");
		}
	},
);

test(
	"the stop of a local run whose engine ends on SIGTERM does not wait out its time: the engine that this process started ended, and Node did not collect it yet",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const engine = await engineThatRuns(ENGINE_THAT_ENDS_ON_SIGTERM);
		const local = localRunOf(engine.pid);
		try {
			const line = endTheLocalRunWithNoPush(local, NOW, WAIT_THAT_FAILS_THE_TEST_WHEN_IT_IS_WAITED_OUT_MS);
			assert.ok(line.startsWith(`; the engine process ${engine.pid} ended on SIGTERM; the local run is over`), line);
			assert.equal(await engine.endedBy(), "SIGTERM");
			assert.ok(existsSync(join(local.folder.record, OVER_FILE)));
		} finally {
			engine.process.kill("SIGKILL");
		}
	},
);

test("the stop of a local run whose engine is gone sends no signal, and the record holds over", () => {
	const PID_THAT_NO_PROCESS_HAS = 2 ** 30;
	const local = localRunOf(PID_THAT_NO_PROCESS_HAS);
	const line = endTheLocalRunWithNoPush(local, NOW);
	assert.ok(line.startsWith("; the local run is over with no push"), line);
	assert.ok(existsSync(join(local.folder.record, OVER_FILE)));
});
