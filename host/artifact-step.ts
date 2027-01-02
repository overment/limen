import { spawn } from "node:child_process";
import { delimiter, isAbsolute } from "node:path";
import { Duplex } from "node:stream";
import { developerToolsOf, SHELL_IN_THE_SANDBOX } from "../extension/sandbox-plan.ts";
import { stopProcessTree } from "./process.ts";

type Step = {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly timeoutMs: number;
	readonly stop: AbortSignal;
	readonly logTail?: (text: string) => void;
	readonly outputBytes?: number;
	readonly channel?: (stream: Duplex) => void;
};

export const HOST_GIT = "/usr/bin/git";
export const HOST_PATH = "/usr/bin:/bin";
export const disposableGitEnvironment = (scratch: string) => ({
	PATH: HOST_PATH,
	HOME: scratch,
	TMPDIR: scratch,
	DEVELOPER_DIR: developerToolsOf(process.env)?.folder,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_ATTR_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
});
export const generatorPath = (path: string) => path.split(delimiter).filter(isAbsolute).join(delimiter) || HOST_PATH;
const MOST_GIT_OUTPUT_BYTES = 4096;
const TIMED_OUT = 124;
const CONFLICT = 3;
const MOST_MS_FOR_SANDBOX_CLEANUP = 1000;
const now = () => Number(process.hrtime.bigint() / 1_000_000n);

export function runArtifactStep(binary: string, args: readonly string[], step: Step) {
	const { cwd, env, timeoutMs, stop, logTail, outputBytes } = step;
	const limit = outputBytes ?? MOST_GIT_OUTPUT_BYTES;
	stop.throwIfAborted();
	const git = binary === HOST_GIT;
	const channel = step.channel ? ["--channel"] : [];
	const argv = [import.meta.filename, ...channel, String(process.pid), String(now() + timeoutMs), cwd, binary, ...args];
	const supervisor = spawn(process.execPath, argv, {
		cwd: "/",
		env,
		detached: true,
		stdio: ["pipe", git || logTail || outputBytes ? "pipe" : "ignore", "ignore", step.channel ? "pipe" : "ignore"],
	});
	return new Promise<string>((resolve, reject) => {
		const end = () => supervisor.stdin?.destroy();
		stop.addEventListener("abort", end, { once: true });
		let output = Buffer.alloc(0);
		supervisor.stdout?.on("data", (part: Buffer) => {
			if (logTail) {
				output = Buffer.concat([output, part]).subarray(-limit);
			} else if (output.length <= limit) {
				output = Buffer.concat([output, part]);
			}
		});
		supervisor.once("error", reject);
		const port = supervisor.stdio[3];
		if (step.channel && port instanceof Duplex) {
			step.channel(port);
		}
		supervisor.once("close", (status) => {
			stop.removeEventListener("abort", end);
			const text = outputBytes ? output.toString() : output.toString().trim();
			logTail?.(text);
			if (!stop.aborted && status === CONFLICT && git && args[0] === "merge-tree") {
				resolve("");
				return;
			}
			if (stop.aborted || status !== 0 || output.length > limit) {
				const why = status === TIMED_OUT ? "timed out" : `exited with ${status}`;
				reject(Error(`${git ? "Git" : "generator"} ${why}`));
				return;
			}
			resolve(text);
		});
	});
}

function supervise([watch, deadline, cwd, binary, ...args]: string[], channel: boolean) {
	if (Number(watch) !== process.ppid) {
		process.exitCode = 1;
		return;
	}
	const cutoff = Number(deadline);
	if (!binary || !cwd || !(cutoff > now())) {
		process.exitCode = TIMED_OUT;
		return;
	}
	const git = binary === HOST_GIT;
	const watcher = binary === SHELL_IN_THE_SANDBOX && process.platform === "darwin";
	const child = spawn(binary, args, {
		cwd,
		detached: true,
		stdio: [watcher ? "pipe" : "ignore", git ? "inherit" : "pipe", "ignore", channel ? 3 : "ignore"],
	});
	child.stdout?.pipe(process.stdout, { end: false });
	let stopped = false;
	let timer = setTimeout(() => end(TIMED_OUT), cutoff - now());
	function kill() {
		if (child.pid) {
			try {
				stopProcessTree(child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
				process.exitCode = 1;
			}
		}
	}
	function end(status: number) {
		if (stopped) {
			return;
		}
		stopped = true;
		process.exitCode = now() >= cutoff ? TIMED_OUT : status;
		clearTimeout(timer);
		if (!watcher) {
			kill();
			return;
		}
		child.stdin?.destroy();
		timer = setTimeout(() => {
			process.exitCode ||= 1;
			kill();
			child.stdout?.destroy();
		}, MOST_MS_FOR_SANDBOX_CLEANUP);
	}
	const lostWatch = () => end(1);
	process.stdout.on("error", lostWatch);
	process.stdin.once("end", lostWatch).once("error", lostWatch).resume();
	child.once("error", () => end(1));
	child.once("exit", (status) => {
		if (git && args[0] === "merge-tree" && status === 1) {
			end(CONFLICT);
			return;
		}
		end(status === 0 ? 0 : 1);
	});
	child.once("close", () => {
		clearTimeout(timer);
		process.stdin.destroy();
	});
}

if (process.argv[1] === import.meta.filename) {
	const channel = process.argv[2] === "--channel";
	supervise(process.argv.slice(channel ? 3 : 2), channel);
}
