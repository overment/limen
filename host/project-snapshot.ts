import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BadLock, LockOfARun } from "../github/claim.ts";
import { branchName } from "../github/names.ts";
import type { PollEvidence } from "../github/poll.ts";
import type { Exec } from "./exec.ts";
import { publication } from "./nearby-work.ts";
import {
	isPictureCommit,
	MOST_PATH_CHARACTERS,
	MOST_PICTURE_LINKS,
	MOST_PICTURE_PATHS,
	MOST_PICTURE_ROWS,
	type PictureSource,
	projectPicture,
	usablePicturePoll,
	visibleIssues,
} from "./project-picture.ts";
import { REMOTE, type Workspace } from "./workspace.ts";

export type PictureScope = Pick<Workspace, "defaultBranch" | "base" | "head"> & {
	readonly repository: string;
	readonly repositoryId: number;
	readonly current: number;
	readonly observedAt: number;
	readonly code: string;
	readonly cloneUrl: string;
	readonly revision: string;
};

type Input = Pick<PictureSource, "host" | "work"> & {
	readonly scope: PictureScope;
	readonly git: Exec;
	readonly dependencies?: PictureSource["dependencies"];
};
type GitRead = (...argv: string[]) => string | undefined;
const ORIGIN = `refs/remotes/${REMOTE}/`;
const REF_FIELDS = "%(refname)%00%(objectname)%00%(symref)%00%(objecttype)";
const LOCAL_ONLY = {
	GIT_ALLOW_PROTOCOL: "",
	GIT_NO_LAZY_FETCH: "1",
	GIT_NO_REPLACE_OBJECTS: "1",
	GIT_OPTIONAL_LOCKS: "0",
};
const PARTIAL_CLONE_KEYS = String.raw`^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$`;
const NO_MATCH = 1;
const MOST_MS_PER_READ = 5000;
const MOST_GIT_BYTES = MOST_PICTURE_PATHS * (4 * MOST_PATH_CHARACTERS + 1);

function checkoutOf(read: GitRead, scope: PictureScope, issues: readonly number[]) {
	const { defaultBranch, base, head, cloneUrl } = scope;
	if (
		read("config", "--local", "--no-includes", "--name-only", "--get-regexp", PARTIAL_CLONE_KEYS) !== "" ||
		read("remote", "get-url", REMOTE) !== `${cloneUrl}\n` ||
		read("rev-parse", "--is-shallow-repository", "--verify", "HEAD^{commit}") !== `false\n${head}\n`
	) {
		return undefined;
	}
	const current = branchName(scope.current);
	const names = new Set(["HEAD", defaultBranch, current, ...issues.map(branchName)].map((name) => `${ORIGIN}${name}`));
	const refs = read("for-each-ref", `--format=${REF_FIELDS}`, "--", ...names);
	if (!refs?.endsWith("\n")) {
		return undefined;
	}
	const remoteHeads = new Map<string, string>();
	let confirmed = false;
	for (const line of refs.slice(0, -1).split("\n")) {
		const [ref, sha, target, type] = line.split("\0");
		if (!ref || !sha || !isPictureCommit(sha) || type !== "commit") {
			return undefined;
		}
		if (ref === `${ORIGIN}HEAD`) {
			confirmed = target === `${ORIGIN}${defaultBranch}` && sha === base;
		} else if (names.has(ref) && target === "") {
			remoteHeads.set(ref.slice(ORIGIN.length), sha);
		}
	}
	if (!remoteHeads.has(current) && read("symbolic-ref", "-q", "--no-recurse", `${ORIGIN}${current}`) !== "") {
		return undefined;
	}
	if (!confirmed || remoteHeads.get(defaultBranch) !== base || (remoteHeads.get(current) ?? base) !== head) {
		return undefined;
	}
	return { defaultBranch, remoteHeads };
}

function changedPaths(read: GitRead, base: string, head: string) {
	const names = read(
		"diff",
		"--name-only",
		"-z",
		"--no-ext-diff",
		"--no-textconv",
		"--no-renames",
		"--ignore-submodules=none",
		"--merge-base",
		base,
		head,
		"--",
	);
	if (names === "") {
		return [];
	}
	if (!names?.endsWith("\0") || names.length > MOST_PICTURE_PATHS * (MOST_PATH_CHARACTERS + 1)) {
		return undefined;
	}
	const paths = names.slice(0, -1).split("\0");
	return paths.length <= MOST_PICTURE_PATHS ? paths : undefined;
}

function filesOf(read: GitRead, source: PictureSource, evidence: PollEvidence, head: string) {
	const { work, host, checkout, current, base, repositoryId } = source;
	const visible = visibleIssues(work, evidence);
	const branch = (n: number) => publication(n, work, evidence, host, checkout).head;
	if (!visible.has(current) || branch(current) !== head) {
		return undefined;
	}
	const own = changedPaths(read, base, head);
	if (!own) {
		return undefined;
	}
	const files = new Map([[current, { repositoryId, base, head, complete: true, paths: own }]]);
	let remaining = MOST_PICTURE_ROWS;
	for (const issue of [...visible].sort((a, b) => b - a)) {
		const other = branch(issue);
		if (issue === current || !other) {
			continue;
		}
		const paths = changedPaths(read, base, other);
		if (paths) {
			files.set(issue, { repositoryId, base, head: other, complete: true, paths });
		}
		if (--remaining === 0) {
			break;
		}
	}
	return files;
}

function declarations(value: PictureSource["dependencies"]) {
	if (!value || !Array.isArray(value.edges) || value.edges.length > MOST_PICTURE_LINKS) {
		return undefined;
	}
	const { repositoryId, observedAt, complete, edges } = value;
	if (!edges.every((edge) => Array.isArray(edge) && edge.length === 3 && edge.every(Number.isSafeInteger))) {
		return undefined;
	}
	return { repositoryId, observedAt, complete, edges: edges.map((edge) => [...edge]) };
}

function observations({ host, work, dependencies }: Input) {
	const { observedAt, locks, poll } = work;
	const { issues, pullRequests, requests, cost, repositoryId } = poll;
	const numbers = issues.map((issue) => issue.number);
	const ofARun = new Map<number, LockOfARun>();
	const bad = new Map<number, BadLock>();
	for (const number of numbers) {
		const claim = locks.ofARun.get(number);
		const problem = locks.bad.get(number);
		if (claim) {
			ofARun.set(number, claim);
		}
		if (problem) {
			bad.set(number, problem);
		}
	}
	const pending = pullRequests.map((pull) => pull.number).filter((number) => host.branchesToConfirm.has(number));
	return structuredClone({
		host: { repository: host.repository, markAuthor: host.markAuthor, branchesToConfirm: new Set(pending) },
		poll: { issues, pullRequests, requests, cost, repositoryId },
		observedAt,
		locks: { ofARun, bad },
		contradicted: new Set(numbers.filter(work.headContradicted)),
		dependencies: declarations(dependencies),
	});
}

function proofOf({ poll }: ReturnType<typeof observations>, proof: PollEvidence) {
	const agreed = new Map<string, string>();
	for (const { branch, head } of poll.pullRequests) {
		if (proof.localHeadsAgree(branch, head)) {
			agreed.set(branch, head);
		}
	}
	return {
		parents: new Map(proof.parents),
		ownerTitles: new Map(proof.ownerTitles),
		repeated: new Set(proof.repeated),
		unverifiedPulls: new Set(proof.unverifiedPulls),
		agreed,
	};
}

function capture(input: Input, scope: PictureScope, read: GitRead) {
	const { repository, defaultBranch, base, head, repositoryId, current } = scope;
	const original = input.work.poll;
	const { forRun } = original;
	const data = observations(input);
	const { host, observedAt, locks, poll, contradicted, dependencies } = data;
	const numbers = poll.issues.map((issue) => issue.number);
	const checkout = checkoutOf(read, scope, numbers);
	const proof = checkout && forRun(repository, defaultBranch, current);
	if (!checkout || !proof) {
		return undefined;
	}
	const verified = proofOf(data, proof);
	const evidence = {
		defaultHead: undefined,
		titlesFor: proof.titlesFor,
		...verified,
		localHeadsAgree: (branch: string, head: string) => verified.agreed.get(branch) === head,
	};
	const work = {
		observedAt,
		locks,
		poll: { ...poll, forRun: () => evidence, forIndex: () => undefined },
		headContradicted: (issue: number) => contradicted.has(issue),
	};
	const source = { host, work, checkout, current, base, repositoryId, dependencies, files: undefined };
	const files = filesOf(read, source, evidence, head);
	const stillCurrent = (allowed: () => boolean) =>
		isDeepStrictEqual(checkout, checkoutOf(read, scope, numbers)) &&
		allowed() &&
		isDeepStrictEqual(scope, input.scope) &&
		original === input.work.poll &&
		forRun === original.forRun &&
		isDeepStrictEqual(data, observations(input)) &&
		isDeepStrictEqual(verified, proofOf(data, proof));
	return { source: { ...source, files }, stillCurrent };
}

export function readProjectPicture(input: Input, access: () => PictureScope | undefined, clock: () => number) {
	let accessChecks = 0;
	let gitReads = 0;
	let gitBytes = 0;
	let captured: ReturnType<typeof capture>;
	let started = 0;
	const scope = { ...input.scope };
	const { code, repository, repositoryId, current, observedAt, base, head, revision } = scope;
	const { git } = input;
	const read: GitRead = (...args) => {
		gitReads++;
		try {
			const answer = git({
				argv: ["--git-dir=.git", ...args],
				cwd: code,
				environment: LOCAL_ONLY,
				timeoutMs: MOST_MS_PER_READ,
				stdoutInBase64: true,
			});
			const bytes = Buffer.from(answer.stdout, "base64");
			gitBytes += bytes.length;
			if (
				bytes.length > MOST_GIT_BYTES ||
				answer.status !== (args[0] === "config" || args[0] === "symbolic-ref" ? NO_MATCH : 0) ||
				answer.stderr ||
				bytes.toString("base64") !== answer.stdout
			) {
				return undefined;
			}
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		} catch {
			return undefined;
		}
	};
	const allowed = () => {
		accessChecks++;
		return isDeepStrictEqual(scope, access());
	};
	const currentSource = () => {
		if (captured) {
			return captured.stillCurrent(allowed) ? captured.source : undefined;
		}
		if (!allowed()) {
			return undefined;
		}
		started = clock();
		if (
			!revision?.trim() ||
			!isAbsolute(code) ||
			!scope.cloneUrl ||
			!isPictureCommit(head) ||
			repository !== input.host.repository ||
			observedAt !== input.work.observedAt ||
			!usablePicturePoll(input.work, repositoryId, current, base, started)
		) {
			return undefined;
		}
		captured = capture(input, scope, read);
		return captured?.source;
	};
	const picture = projectPicture(currentSource, () => {
		const now = clock();
		return now < started ? Number.NaN : now;
	});
	return { picture, pictureBytes: Buffer.byteLength(picture), gitReads, gitBytes, accessChecks };
}
