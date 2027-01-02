import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { HOST_GIT, HOST_PATH, runArtifactStep } from "../host/artifact-step.ts";
import { SANDBOX_EXEC } from "./sandbox.ts";
import { BWRAP } from "./sandbox-bwrap.ts";
import { SHELL_IN_THE_SANDBOX } from "./sandbox-plan.ts";

const MOST_MS = 5000;
const MOST_BYTES = 16 * 1024;
const MAC_GIT = [
	"/Library/Developer/CommandLineTools/usr/bin/git",
	"/Applications/Xcode.app/Contents/Developer/usr/bin/git",
];
const TOOLS = [
	SHELL_IN_THE_SANDBOX,
	..."cat ls pwd sleep".split(" ").map((name) => `/bin/${name}`),
	..."awk basename cmp cut diff dirname find grep head nl od readlink sed sort stat tail tr uniq wc"
		.split(" ")
		.map((name) => `/usr/bin/${name}`),
];

const environment = (path: string) => ({
	PATH: path,
	HOME: "/nonexistent",
	TMPDIR: "/",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_ATTR_NOSYSTEM: "1",
	GIT_ALLOW_PROTOCOL: "",
	GIT_TERMINAL_PROMPT: "0",
	GIT_OPTIONAL_LOCKS: "0",
	NODE_V8_COVERAGE: "",
});

function macProfile(git: string) {
	const tools = [...TOOLS, git].map((path) => `(literal "${path}")`).join(" ");
	return `(version 1)
(deny default)
(allow process-fork)
(allow sysctl-read (sysctl-name "hw.pagesize") (sysctl-name "hw.pagesize_compat") (sysctl-name "hw.memsize"))
(allow file-read-metadata (literal (param "PARENT")))
(allow process-exec file-read* file-map-executable ${tools})
(allow file-read* file-map-executable (subpath "/usr/lib"))
(allow file-read* (literal "/") (literal "/dev/null") (subpath (param "CODE")))
(allow file-write-data (literal "/dev/null"))
(deny syscall-unix (syscall-number SYS_setpgid) (syscall-number SYS_setsid) (syscall-number SYS_posix_spawn))`;
}

export function landingBwrapArguments(code?: string) {
	const libraries = ["/lib", "/lib64", "/usr/lib", "/usr/lib64"];
	return [
		"--unshare-user",
		"--disable-userns",
		"--unshare-pid",
		"--unshare-net",
		"--unshare-ipc",
		"--unshare-uts",
		"--die-with-parent",
		"--new-session",
		"--cap-drop",
		"ALL",
		"--clearenv",
		...Object.entries(environment(HOST_PATH)).flatMap(([name, value]) => ["--setenv", name, value]),
		...libraries.flatMap((path) => ["--ro-bind-try", path, path]),
		...[...TOOLS, HOST_GIT].flatMap((path) => ["--ro-bind", path, path]),
		"--dev-bind",
		"/dev/null",
		"/dev/null",
		...(code ? ["--ro-bind", code, code] : []),
		"--remount-ro",
		"/",
		"--chdir",
		code ?? "/",
	];
}

function sandbox(command: string, code?: string) {
	const shell = [SHELL_IN_THE_SANDBOX, "--noprofile", "--norc", "-c", `exec 2>&1\n${command}`];
	if (process.platform === "linux") {
		return { binary: BWRAP, args: [...landingBwrapArguments(code), ...shell], env: environment(HOST_PATH) };
	}
	if (process.platform === "darwin") {
		const git = MAC_GIT.find((path) => existsSync(path));
		if (git) {
			const folder = code ?? "/dev/null";
			const args = ["-D", `CODE=${folder}`, "-D", `PARENT=${dirname(folder)}`, "-p", macProfile(git), ...shell];
			return { binary: SANDBOX_EXEC, args, env: environment(`${dirname(git)}:${HOST_PATH}`) };
		}
	}
	return undefined;
}

export function landingBashAvailable(): boolean {
	const probe = sandbox("git --version");
	if (!probe) {
		return false;
	}
	const { binary, args, env } = probe;
	return (
		spawnSync(binary, args, { cwd: "/", env, stdio: "ignore", timeout: MOST_MS, killSignal: "SIGKILL" }).status === 0
	);
}

export async function landingBash(code: string, command: string, signal?: AbortSignal): Promise<string> {
	const stop = signal ?? new AbortController().signal;
	stop.throwIfAborted();
	if (!isAbsolute(code) || !lstatSync(code).isDirectory() || !lstatSync(join(code, ".git")).isDirectory()) {
		throw Error("Landing Bash needs the combined checkout");
	}
	const cwd = realpathSync(code);
	const plan = sandbox(command, cwd);
	if (!plan || cwd === "/") {
		throw Error("No read-only sandbox for landing Bash");
	}
	const { binary, args, env } = plan;
	try {
		const result = await runArtifactStep(binary, args, { cwd, env, stop, timeoutMs: MOST_MS, outputBytes: MOST_BYTES });
		if (Buffer.byteLength(result) > MOST_BYTES) {
			throw Error("Landing Bash exceeded its output budget");
		}
		return result;
	} catch (error) {
		stop.throwIfAborted();
		throw error;
	}
}
