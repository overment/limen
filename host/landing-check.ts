import { mkdir, mkdtemp, readdir, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { openRunRecord } from "../extension/record.ts";
import { SHELL_IN_THE_SANDBOX } from "../extension/sandbox-plan.ts";
import { checkoutOf } from "../extension/work-folder.ts";
import { branchName } from "../github/names.ts";
import type { MergeCheck } from "./artifact-config.ts";
import { type ArtifactHost, disposableCommand } from "./artifact-generation.ts";
import { disposableGitEnvironment, HOST_GIT, runArtifactStep } from "./artifact-step.ts";
import { FULL_COMMIT } from "./build.ts";
import { messageOf } from "./error-facts.ts";
import { gitCredentialOfTheToken } from "./github-token.ts";
import { additiveDocument } from "./landing-document.ts";
import { type Combination, type Drop, decision, type Integrate } from "./landing-integrator.ts";
import type { ActionOf, Host } from "./tick-state.ts";
import { MOST_MS_OF_A_FULL_CLONE } from "./workspace.ts";

export type Batch = {
	readonly repositoryId: number;
	readonly branch: string;
	readonly base: string;
	readonly heads: readonly ActionOf<"merge">[];
	readonly check: MergeCheck | undefined;
	readonly key: string;
};
type Source = ArtifactHost & Pick<Host, "localCopy">;
export type Verification = (
	| { readonly passed: true; readonly trees: Readonly<Record<number, string>> }
	| { readonly passed: false }
) & {
	readonly included: readonly number[];
	readonly conflicts: readonly number[];
	readonly problem?: string;
	readonly dropped?: Drop;
	readonly combination?: Combination;
};

const identity = { GIT_AUTHOR_NAME: "Landing", GIT_AUTHOR_EMAIL: "landing@example.com" };

async function checkout(host: Source, scratch: string, batch: Batch, stop: AbortSignal) {
	const cwd = checkoutOf(join(scratch, "work"));
	const env = {
		...disposableGitEnvironment(scratch),
		...identity,
		GIT_COMMITTER_NAME: identity.GIT_AUTHOR_NAME,
		GIT_COMMITTER_EMAIL: identity.GIT_AUTHOR_EMAIL,
	};
	const local = { cwd, env, stop, timeoutMs: MOST_MS_OF_A_FULL_CLONE };
	const remote = {
		...local,
		cwd: scratch,
		env: { ...env, GH_TOKEN: host.readerEnvironment?.().GH_TOKEN, ...gitCredentialOfTheToken() },
	};
	const reference = host.localCopy ? ["--reference-if-able", host.localCopy.folder, "--dissociate"] : [];
	const clone = ["clone", "--quiet", "--template=", "--no-local", "--no-tags", "--no-checkout", ...reference];
	await runArtifactStep(HOST_GIT, [...clone, "--", host.cloneUrl, cwd], remote);
	const git = (...args: string[]) => runArtifactStep(HOST_GIT, args, local);
	const tip = (branch: string) => git("rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`);
	if (!FULL_COMMIT.test(batch.base) || (await tip(batch.branch)) !== batch.base) {
		throw Error(`origin/${batch.branch} changed before the check`);
	}
	const raw = (...args: string[]) => runArtifactStep(HOST_GIT, args, { ...local, outputBytes: 128 * 1024 });
	const merge = (commit: string, head: string, logTail: (text: string) => void) =>
		runArtifactStep(HOST_GIT, ["merge-tree", "--write-tree", commit, head], { ...local, logTail });
	return { cwd, git, tip, raw, merge };
}

type Checkout = Awaited<ReturnType<typeof checkout>>;

async function combine({ git, tip, merge }: Checkout, batch: Batch) {
	const conflicts: number[] = [];
	const included: number[] = [];
	const errors: string[] = [];
	const trees: Record<number, string> = {};
	let commit = batch.base;
	for (const { issue, head, pullRequest } of batch.heads) {
		if (!FULL_COMMIT.test(head) || (await tip(branchName(issue))) !== head) {
			throw Error(`Branch of #${pullRequest} moved before the check`);
		}
		let report = "";
		const tree = await merge(commit, head, (text) => {
			report = text;
		});
		if (!tree) {
			conflicts.push(pullRequest);
			errors.push(`#${pullRequest}: ${report}`);
			continue;
		}
		if (!FULL_COMMIT.test(tree)) {
			throw Error(`No merge tree for #${pullRequest}`);
		}
		commit = await git("commit-tree", tree, "-p", commit, "-p", head, "-m", `Landing #${pullRequest}`);
		trees[pullRequest] = tree;
		included.push(pullRequest);
	}
	await git("checkout", "--quiet", "--detach", commit);
	return { included, trees, conflicts, output: errors.join("\n") };
}

const RECENT_FAILURES = 16;

async function retain(folder: string, batch: Batch, repository: string, result: Verification, log: string) {
	const record = openRunRecord(folder);
	const name = `failure-${batch.key}.json`;
	const { combination, ...facts } = result;
	const failure = {
		...batch,
		repository,
		...facts,
		combined: combination?.pullRequest,
		log: stripVTControlCharacters(Buffer.from(log).subarray(-4096).toString().trim()),
	};
	record.replaceWhole(name, `${JSON.stringify(failure)}\n`);
	const others = (await readdir(folder)).filter((file) => file !== name && /^failure-[a-f0-9]{64}\.json$/.test(file));
	if (others.length >= RECENT_FAILURES) {
		const previous = await Promise.all(
			others.map(async (file) => ({ file, time: (await stat(record.path(file))).mtimeMs })),
		);
		for (const { file } of previous.sort((a, b) => b.time - a.time).slice(RECENT_FAILURES - 1)) {
			await unlink(record.path(file));
		}
	}
	return record.path(name);
}

type Attempt = {
	host: Source;
	batch: Batch;
	stop: AbortSignal;
	confirm: () => void;
	execute: typeof runArtifactStep;
	scratch: string;
};

async function check({ host, batch, stop, confirm, execute, scratch }: Attempt, cwd: string) {
	if (!batch.check) {
		return;
	}
	const { env, shell } = disposableCommand(host, batch.check, scratch, cwd, "landing");
	let output = "";
	confirm();
	try {
		await execute(SHELL_IN_THE_SANDBOX, ["-c", shell], {
			cwd,
			env,
			stop,
			timeoutMs: batch.check.timeoutMs,
			outputBytes: 64 * 1024,
			logTail: (text) => {
				output = text;
			},
		});
	} catch (error) {
		stop.throwIfAborted();
		return { failure: `mergeCheck: ${messageOf(error).slice(0, 512)}`, output };
	}
	stop.throwIfAborted();
}

async function evidenceOf(batch: Batch, { cwd, raw }: Checkout, conflicts: number[]) {
	const candidates = [];
	let bytes = 0;
	for (const { pullRequest, head } of batch.heads) {
		const diff = await raw("diff", "--no-ext-diff", "--no-textconv", `${batch.base}...${head}`, "--");
		bytes += Buffer.byteLength(diff);
		if (bytes > 128 * 1024) {
			throw Error("Candidate diffs exceed the integration budget");
		}
		candidates.push({ pullRequest, head, diff });
	}
	const single = conflicts.length === 1 && batch.heads.find(({ pullRequest }) => pullRequest === conflicts[0]);
	const combination = single ? await additiveDocument(raw, single) : undefined;
	return { checkout: cwd, base: batch.base, candidates, conflicts, combination };
}

async function retry(
	attempt: Attempt,
	source: Checkout,
	integrate: Integrate,
	conflicts: number[],
	failed: { failure: string; output: string },
): Promise<Verification> {
	const { batch, scratch, stop, confirm } = attempt;
	const evidence = { ...(await evidenceOf(batch, source, conflicts)), ...failed };
	confirm();
	const answer = await integrate(scratch, evidence, stop);
	stop.throwIfAborted();
	const choice = decision(answer, evidence);
	const heads = batch.heads.filter(({ pullRequest }) => pullRequest !== choice.pullRequest);
	const { included, trees, conflicts: remaining } = await combine(source, { ...batch, heads });
	if (remaining.length) {
		throw Error("The proposed subset still conflicts");
	}
	const plan = "diagnosis" in choice ? { dropped: choice } : { combination: choice };
	if (!included.length) {
		return { passed: false, included, conflicts, ...plan, problem: "No remaining candidate" };
	}
	const recheck = await check(attempt, source.cwd);
	if (recheck) {
		throw Error(`Subset ${recheck.failure}`);
	}
	return { passed: true, included, trees, conflicts, ...plan };
}

export async function verifyLanding(
	host: Source,
	batch: Batch,
	stop: AbortSignal,
	confirm: () => void,
	execute = runArtifactStep,
	integrate?: Integrate,
): Promise<Verification> {
	const folder = join(host.runsRoot, ".landing", String(batch.repositoryId));
	await mkdir(folder, { recursive: true, mode: 0o700 });
	const scratch = await mkdtemp(join(folder, ".check-"));
	const attempt = { host, batch, stop, confirm, execute, scratch };
	let log = "";
	let selection: Pick<Verification, "included" | "conflicts"> = { included: [], conflicts: [] };
	try {
		let source = await checkout(host, scratch, batch, stop);
		const { included, trees, conflicts, output } = await combine(source, batch);
		selection = { included, conflicts };
		const failed = conflicts.length ? { failure: "Git merge conflict", output } : await check(attempt, source.cwd);
		if (!failed) {
			return { passed: true, included, trees, conflicts };
		}
		log = failed.output;
		if (!integrate) {
			throw Error(failed.failure);
		}
		if (!conflicts.length) {
			attempt.scratch = await mkdtemp(join(scratch, "retry-"));
			source = await checkout(host, attempt.scratch, batch, stop);
			await combine(source, batch);
		}
		const result = await retry(attempt, source, integrate, conflicts, failed);
		await retain(folder, batch, host.repository, result, log);
		return result;
	} catch (error) {
		stop.throwIfAborted();
		const problem = messageOf(error).slice(0, 512);
		const result: Verification = { passed: false, ...selection, problem };
		const path = await retain(folder, batch, host.repository, result, log);
		return { ...result, problem: `${problem}; see ${path}` };
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
