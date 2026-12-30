import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { supervised } from "../extension/jobs.ts";
import { openRunRecord } from "../extension/record.ts";
import { commandFormOf } from "../extension/sandbox.ts";
import { linuxSystemOf } from "../extension/sandbox-bwrap.ts";
import { commandEnvironment, SHELL_IN_THE_SANDBOX, sandboxPlanOf, shellQuoted } from "../extension/sandbox-plan.ts";
import { checkoutOf } from "../extension/work-folder.ts";
import type { MergeCheck } from "./artifact-config.ts";
import { disposableGitEnvironment, generatorPath, HOST_GIT, HOST_PATH, runArtifactStep } from "./artifact-step.ts";
import {
	type ArtifactBase,
	artifactSlot,
	checkReplacement,
	pruneArtifacts,
	publishArtifacts,
	verifiedArtifacts,
} from "./base-artifacts.ts";
import { NAME_OF_A_VARIABLE_THAT_HOLDS_A_SECRET } from "./engine.ts";
import { gitCredentialOfTheToken } from "./github-token.ts";
import type { Host } from "./tick-state.ts";

export type ArtifactHost = Pick<
	Host,
	"repository" | "runsRoot" | "baseArtifacts" | "cloneUrl" | "readerEnvironment" | "sandbox" | "targetBranch"
>;
const GIT_TIMEOUT_MS = 2 * 60 * 1000;

async function cleanCheckout(host: ArtifactHost, base: ArtifactBase, scratch: string, stop: AbortSignal) {
	const code = checkoutOf(join(scratch, "work"));
	const env = disposableGitEnvironment(scratch);
	const local = { cwd: code, env, timeoutMs: GIT_TIMEOUT_MS, stop };
	const remote = {
		...local,
		cwd: scratch,
		env: { ...env, GH_TOKEN: host.readerEnvironment?.().GH_TOKEN, ...gitCredentialOfTheToken() },
	};
	const clone = ["clone", "--quiet", "--no-local", "--no-tags", "--depth=1", "--branch", base.branch];
	await runArtifactStep(HOST_GIT, [...clone, "--", host.cloneUrl, code], remote);
	const git = (...args: string[]) => runArtifactStep(HOST_GIT, args, local);
	const head = await git("rev-parse", "--verify", "HEAD^{commit}");
	const ref = await git("symbolic-ref", "--quiet", "HEAD");
	if (ref !== `refs/heads/${base.branch}` || head !== base.commit || (await git("status", "--porcelain"))) {
		throw Error("No clean checkout at the polled base");
	}
	return code;
}

export function disposableCommand(
	host: ArtifactHost,
	recipe: MergeCheck,
	scratch: string,
	checkout: string,
	purpose: "artifacts" | "landing",
) {
	const { name, hidden } = host.sandbox;
	if (name === "none") {
		throw Error("Disposable commands need a sandbox");
	}
	const landing = purpose === "landing";
	const grants = landing ? host.sandbox : undefined;
	const record = openRunRecord(join(scratch, "record"));
	const plan = sandboxPlanOf({
		checkout,
		record: record.dir,
		readOnly: grants?.readOnly ?? [],
		hidden: [...new Set([...hidden, host.runsRoot])],
		machServices: grants?.machServices ?? [],
		localSockets: grants?.localSockets ?? [],
		shared: grants?.shared,
		environment: process.env,
		ownerHome: homedir(),
	});
	const output = join(plan.temp, "output");
	mkdirSync(output, { mode: 0o700 });
	const path = generatorPath(plan.path);
	const configured = Object.entries(grants?.commandVariables ?? {}).filter(
		([key]) => !NAME_OF_A_VARIABLE_THAT_HOLDS_A_SECRET.test(key) && !key.startsWith("GIT_CONFIG_"),
	);
	const variables: Record<string, string> = {
		...commandEnvironment(plan, process.env, name, Object.fromEntries(configured)),
		PATH: path,
		...(!landing && { LIMEN_BASE_ARTIFACTS: output }),
	};
	const folders = { ...plan.folders, above: [] };
	const form = commandFormOf(name, { ...plan, folders }, record, linuxSystemOf, variables);
	const outer = landing ? commandEnvironment(plan, process.env, name, {}) : variables;
	const env = { ...outer, PATH: HOST_PATH };
	if (name === "bwrap") {
		return { env, variables, output, shell: form(landing ? `exec 2>&1\n${recipe.command}` : recipe.command) };
	}
	const redirect = landing ? "exec 1>&4 2>&1 4>&-" : "exec 4>&-";
	const exports = configured.map(([key, value]) => `export ${key}=${shellQuoted(value)}`);
	const command = [redirect, `export PATH=${shellQuoted(path)}`, ...exports, recipe.command].join("\n");
	const waitForWatcher = `exec 4>&1\n${supervised(command, "/dev/null", "$PPID")}`;
	return { env, variables, output, shell: form(waitForWatcher) };
}

export async function generateArtifacts(
	host: ArtifactHost,
	base: ArtifactBase,
	stop: AbortSignal,
	execute = runArtifactStep,
) {
	stop.throwIfAborted();
	const recipe = host.baseArtifacts?.();
	if (!recipe?.toolchainDigest || host.sandbox.name === "none") {
		return;
	}
	const entry = artifactSlot(host, base, recipe, true);
	const scratch = mkdtempSync(join(entry.cache, ".build-"));
	try {
		const hit = verifiedArtifacts(entry);
		if (!hit) {
			checkReplacement(entry);
			const cwd = await cleanCheckout(host, base, scratch, stop);
			const { env, variables, output, shell } = disposableCommand(host, recipe, scratch, cwd, "artifacts");
			entry.confirmInputs(variables);
			await execute(SHELL_IN_THE_SANDBOX, ["-c", shell], { cwd, env, stop, timeoutMs: recipe.timeoutMs });
			stop.throwIfAborted();
			publishArtifacts(entry, output, scratch);
		}
		if (pruneArtifacts(entry, scratch) > 0) {
			return "retirement-deferred";
		}
		return hit ? "reused" : "generated";
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
