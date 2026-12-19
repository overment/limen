import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Answer, Exec } from "../host/exec.ts";
import type { UpdateFacts } from "./update.ts";
import type { ApplyFacts } from "./update-apply.ts";

type Pin = NonNullable<UpdateFacts["pin"]>;
const quietSuccess = (answer: Answer) => answer.status === 0 && !answer.stderr && !answer.stdout;
const FETCH = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"];

export function publicUpdate(facts: ApplyFacts, pin: Pin): ApplyFacts {
	const { PATH, XDG_CONFIG_HOME, XDG_DATA_HOME, LIMEN_CONFIG, LIMEN_RUNS_DIR } = facts.environment;
	const environment = { HOME: facts.home, PATH, XDG_CONFIG_HOME, XDG_DATA_HOME, LIMEN_CONFIG, LIMEN_RUNS_DIR };
	const local = {
		HOME: facts.home,
		TMPDIR: facts.tempFolder,
		PATH: PATH ?? "/usr/bin:/bin",
		...(XDG_CONFIG_HOME ? { XDG_CONFIG_HOME } : {}),
		GIT_ALLOW_PROTOCOL: "file",
		GIT_NO_LAZY_FETCH: "1",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
	const program = (binary: string): Exec => {
		const run = facts.program(binary);
		if (binary !== "git" && binary !== facts.nodePath) {
			return run;
		}
		return (call) => run({ ...call, inheritEnvironment: false, environment: { ...local, ...call.environment } });
	};
	return { ...facts, environment, program, pin: { ...pin, public: true } };
}

export function publicOrigin(git: (argv: readonly string[]) => Answer, effective: string, repository: string) {
	const url = `https://github.com/${repository}`;
	const raw = git(["config", "--null", "--get-all", "remote.origin.url"]);
	if (raw.status !== 0 || raw.stderr || repository.endsWith("/.") || repository.endsWith("/..")) {
		return false;
	}
	return [url, `${url}.git`].some((one) => raw.stdout === `${one}\0` && effective === `${one}\n`);
}

export function fetchPublicMain(facts: UpdateFacts, pin: Pin, ref: string, timeoutMs: number): string | undefined {
	const folder = mkdtempSync(join(facts.tempFolder, "limen-public-"));
	try {
		const git = facts.program("git");
		const environment = {
			HOME: folder,
			XDG_CONFIG_HOME: folder,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_ALLOW_PROTOCOL: "https",
			GIT_TERMINAL_PROMPT: "0",
		};
		const isolated = (argv: string[]) => git({ argv, cwd: folder, inheritEnvironment: false, environment, timeoutMs });
		if (!quietSuccess(isolated(["init", "--quiet", "--bare", "--template=", "--initial-branch=main"]))) {
			return "Cannot prepare an isolated public fetch.";
		}
		const url = `https://github.com/${pin.repository}.git`;
		const fetched = isolated(["-c", "http.followRedirects=false", ...FETCH, url, `+refs/heads/main:${ref}`]);
		if (!quietSuccess(fetched)) {
			return `Anonymous fetch failed or returned unexpected output (exit ${fetched.status}).`;
		}
		const tip = isolated(["rev-parse", "--verify", ref]);
		if (tip.status !== 0 || tip.stderr || tip.stdout !== `${pin.commit}\n`) {
			return "The public main tip is unknown or does not match --pin. Nothing was staged.";
		}
		const imported = git({
			argv: [...FETCH, folder, `+${ref}:${ref}`],
			cwd: facts.copy,
			inheritEnvironment: false,
			environment: { GIT_ALLOW_PROTOCOL: "file" },
			timeoutMs,
		});
		return quietSuccess(imported) ? undefined : `Cannot verify the local import (exit ${imported.status}).`;
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}
