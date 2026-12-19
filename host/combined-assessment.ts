import { createHash } from "node:crypto";
import { type Exec, succeeded } from "./exec.ts";
import { type PictureSource, projectPicture } from "./project-picture.ts";

type Scope = {
	readonly repositoryId: number;
	readonly base: string;
	readonly head: string;
	readonly objective: string;
};

type PullRequest = {
	readonly repositoryId: number;
	readonly number: number;
	readonly merged: boolean;
	readonly mergeCommit: string;
	readonly changedFiles: number;
};

type Snapshot = {
	readonly repositoryId: number;
	readonly folder: string;
	readonly pullRequests: readonly PullRequest[] | undefined;
	readonly picture: PictureSource | undefined;
	readonly assessed: ReadonlySet<string> | undefined;
};

type Inputs = {
	readonly git: Exec;
	readonly currentSource: () => Snapshot | undefined;
	readonly clock: () => number;
};

type Landing = { readonly number: number; readonly commit: string; readonly paths: readonly string[] };
type Reference = { readonly commit: string; readonly path: string };

const MAX_PULL_REQUESTS = 16;
const MAX_PATHS = 256;
const MAX_PATH_BYTES = 512;
const MAX_TEXT_BYTES = 1024;
const MAX_FINDINGS = 3;
const MAX_REFERENCES = 8;
const MAX_GAPS = 8;
const NO_ACCESS = { status: "missing", reason: "Repository access or snapshot unavailable." } as const;
const missing = (reason: string) => ({ status: "missing", reason }) as const;
const incomplete = (reason: string) => ({ status: "incomplete", reason }) as const;
const invalid = (reason: string) => ({ status: "invalid", reason }) as const;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const commitId = (sha: string) => typeof sha === "string" && /^(?!0{40}$)[a-f0-9]{40}$/.test(sha);
const text = (value: unknown): value is string =>
	typeof value === "string" && Buffer.byteLength(value) <= MAX_TEXT_BYTES && value.trim().length > 0;

function inventory(repositoryId: number, pulls: readonly PullRequest[]) {
	if (!Array.isArray(pulls) || pulls.length > MAX_PULL_REQUESTS) {
		return undefined;
	}
	const numbers = new Set<number>();
	const merges = new Map<string, PullRequest>();
	let paths = 0;
	for (const pull of pulls) {
		if (pull?.repositoryId !== repositoryId || pull.merged !== true || !positive(pull.number)) {
			return undefined;
		}
		if (!commitId(pull.mergeCommit) || numbers.has(pull.number) || merges.has(pull.mergeCommit)) {
			return undefined;
		}
		if (!Number.isSafeInteger(pull.changedFiles) || pull.changedFiles < 0 || pull.changedFiles > MAX_PATHS - paths) {
			return undefined;
		}
		paths += pull.changedFiles;
		numbers.add(pull.number);
		merges.set(pull.mergeCommit, pull);
	}
	return merges;
}

function localRead(git: Exec, cwd: string, argv: readonly string[]) {
	const environment = {
		GIT_NO_LAZY_FETCH: "1",
		GIT_ALLOW_PROTOCOL: "",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_GRAFT_FILE: "",
	};
	const answer = git({ cwd, argv, environment, stdoutInBase64: true, timeoutMs: 5000 });
	const encoded = succeeded(answer, "Local range read");
	if (Buffer.byteLength(encoded, "base64") > MAX_PATHS * (MAX_PATH_BYTES + 1)) {
		return undefined;
	}
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(encoded, "base64"));
}

function landed(scope: Scope, source: Snapshot, git: Exec) {
	const { repositoryId, base, head } = scope;
	if (!source.pullRequests) {
		return missing("Merged PR evidence unavailable.");
	}
	const merges = inventory(repositoryId, source.pullRequests);
	if (!merges) {
		return incomplete("Invalid or oversized merged PR inventory.");
	}
	const read = (...argv: string[]) => localRead(git, source.folder, argv);
	const history = read("rev-list", "--first-parent", `--max-count=${merges.size + 1}`, head, "--");
	const chain = history?.trimEnd().split("\n").reverse();
	if (chain?.length !== merges.size + 1 || chain[0] !== base || chain.at(-1) !== head) {
		if (read("cat-file", "-t", base) !== "commit\n") {
			return missing("Base commit unavailable.");
		}
		return incomplete("First-parent history does not cover the exact range and PR count.");
	}
	const pullRequests: Landing[] = [];
	let parent = base;
	for (const commit of chain.slice(1)) {
		const pull = merges.get(commit);
		if (!pull) {
			return incomplete("A first-parent commit has no matching merged PR.");
		}
		const names = read(
			"diff-tree",
			"-r",
			"--name-only",
			"--no-renames",
			"--no-relative",
			"--no-ext-diff",
			"--no-textconv",
			"--ignore-submodules=none",
			"-z",
			parent,
			commit,
			"--",
		);
		const paths = names?.split("\0");
		if (
			paths?.pop() !== "" ||
			paths.length !== pull.changedFiles ||
			paths.some((p) => !p || Buffer.byteLength(p) > MAX_PATH_BYTES)
		) {
			return incomplete("Changed paths incomplete or over the limit.");
		}
		pullRequests.push({ number: pull.number, commit, paths });
		parent = commit;
	}
	return { pullRequests };
}

const fields = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function findingOf(value: unknown, pulls: readonly Landing[]) {
	if (!fields(value)) {
		return undefined;
	}
	const { finding, evidence, uncertainty, nextDecision, references } = value;
	if (!text(finding) || !text(evidence) || !text(uncertainty) || !text(nextDecision)) {
		return undefined;
	}
	if (!Array.isArray(references) || !references.length || references.length > MAX_REFERENCES) {
		return undefined;
	}
	const checked: Reference[] = [];
	for (const reference of references) {
		if (!fields(reference) || typeof reference.path !== "string") {
			return undefined;
		}
		const { commit, path } = reference;
		const pull = pulls.find((p) => p.commit === commit);
		if (!pull?.paths.includes(path)) {
			return undefined;
		}
		checked.push({ commit: pull.commit, path });
	}
	return { finding, evidence, uncertainty, nextDecision, references: checked };
}

function judgmentOf(value: unknown, key: string, pulls: readonly Landing[]) {
	if (!fields(value) || value.key !== key || !text(value.checked)) {
		return invalid("Expected the batch key and a description of the combined check.");
	}
	const gaps: unknown[] | undefined =
		Array.isArray(value.gaps) && value.gaps.length <= MAX_GAPS ? [...value.gaps] : undefined;
	if (!gaps?.every(text)) {
		return invalid("Invalid verification gaps.");
	}
	if (!Array.isArray(value.findings) || value.findings.length > MAX_FINDINGS) {
		return invalid("Expected zero to three findings.");
	}
	const findings = [];
	for (const item of value.findings) {
		const finding = findingOf(item, pulls);
		if (!finding) {
			return invalid("Each finding needs bounded text and exact landed commit and path pairs.");
		}
		findings.push(finding);
	}
	return { status: "assessed", checked: value.checked, gaps, findings } as const;
}

function snapshotOf(inputs: Inputs) {
	try {
		return inputs.currentSource();
	} catch {
		return undefined;
	}
}

function batchOf(scope: Scope, inputs: Inputs, source: Snapshot, judgment: unknown, current: () => boolean) {
	const { repositoryId, base, head, objective } = scope;
	const key = createHash("sha256")
		.update(JSON.stringify([repositoryId, base, head, objective]))
		.digest("hex");
	if (source.assessed?.has(key)) {
		return { status: "already-assessed", key } as const;
	}
	let range: ReturnType<typeof landed>;
	try {
		range = landed(scope, source, inputs.git);
	} catch {
		return missing("Local Git history or changed paths unavailable.");
	}
	if ("reason" in range) {
		return range;
	}
	const batch = { key, repositoryId, base, head, objective, pullRequests: range.pullRequests };
	if (!range.pullRequests.length) {
		if (judgment !== undefined) {
			return invalid("No merged changes to assess.");
		}
		return { ...batch, status: "empty", findings: [] } as const;
	}
	const picture = projectPicture(() => {
		const view = source.picture;
		return current() && view?.repositoryId === repositoryId && view.base === head ? view : undefined;
	}, inputs.clock);
	const gaps: string[] = [];
	if (!source.assessed) {
		gaps.push("Prior assessments unavailable.");
	}
	if (picture === "Unavailable: no confirmed project snapshot.") {
		gaps.push("Project picture unavailable at the range head.");
	}
	if (judgment === undefined) {
		return { ...batch, status: "ready", picture, gaps } as const;
	}
	const report = judgmentOf(judgment, key, range.pullRequests);
	if (report.status === "invalid") {
		return report;
	}
	return { ...batch, ...report, picture, gaps: [...gaps, ...report.gaps] };
}

export function combinedAssessment(scope: Scope, inputs: Inputs, judgment?: unknown) {
	if (!positive(scope.repositoryId) || !commitId(scope.base) || !commitId(scope.head) || !text(scope.objective)) {
		return invalid("Expected a repository ID, full base and head commit IDs and a product objective.");
	}
	const source = snapshotOf(inputs);
	if (!source?.folder || source.repositoryId !== scope.repositoryId) {
		return NO_ACCESS;
	}
	const { repositoryId, folder, pullRequests, picture, assessed } = source;
	let lost = false;
	const current = () => {
		lost ||=
			snapshotOf(inputs) !== source ||
			source.repositoryId !== repositoryId ||
			source.folder !== folder ||
			source.pullRequests !== pullRequests ||
			source.picture !== picture ||
			source.assessed !== assessed;
		return !lost;
	};
	const result = batchOf(scope, inputs, source, judgment, current);
	return current() ? result : NO_ACCESS;
}
