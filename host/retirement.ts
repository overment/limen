import { hash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { LOCAL_RUN_FILE, OVER_FILE, PUBLICATION_RECEIPT, RESULT_FILE } from "../extension/record.ts";
import { readHandoff } from "../github/handoff.ts";
import { branchName, runId } from "../github/names.ts";
import { FULL_COMMIT } from "./build.ts";
import { REPOSITORY_NAME } from "./config.ts";
import { readDisk } from "./disk-reserve.ts";
import type { Exec } from "./exec.ts";
import { pinnedPrivateEntry, privateFolder } from "./private-inventory.ts";
import { processPresence } from "./process.ts";
import { confirmsPublication, MOST_LOCAL_BYTES, publicationSource } from "./publication-receipt.ts";
import { retirementTree, type Target } from "./retirement-tree.ts";
import { localRunFrom, localRunText, matchesRunFolder, type RunFolder, runFolderOf } from "./run-folder.ts";

const EXACT = { bigint: true } as const;
const TWO_DAYS = 48 * 60 * 60 * 1000;
type Attempt = {
	readonly repository: string;
	readonly issue: number;
	readonly attempt: number;
	readonly run: string;
	readonly started: number;
	readonly commit: string;
};
type Evidence = {
	readonly attempt: Attempt;
	readonly remoteCommit: string;
	readonly checkoutHead: string;
	readonly clean: boolean;
	readonly activeProcesses: boolean;
	readonly locked: boolean;
	readonly held: boolean;
	readonly pendingRecovery: boolean;
	readonly pendingExport: boolean;
	readonly disposable: boolean;
	readonly inventory: string;
	readonly target: Target;
};
type Lease = {
	readonly isolatedGit: Exec;
	readonly held: () => boolean;
	readonly inspect: (attempt: Attempt, target: Target, inventory: string) => Evidence | undefined;
	readonly release: () => void;
};
export type RetentionAuthority = { readonly acquire: (attempt: Attempt) => Lease | undefined };

function fileIn(folder: RunFolder, name: string, limit: number) {
	const path = join(folder.record, name);
	const info = lstatSync(path, EXACT);
	if (!info.isFile() || info.nlink !== 1n || info.size > limit || info.dev !== privateFolder(folder.root).dev) {
		throw Error("Unsafe record");
	}
	let text = "";
	pinnedPrivateEntry(path, info, (fd) => {
		text = readFileSync(fd, "utf8");
	});
	return { text, info };
}

function publication(folder: RunFolder, name: string, now: number) {
	const local = fileIn(folder, LOCAL_RUN_FILE, MOST_LOCAL_BYTES).text;
	const facts = localRunFrom(local, LOCAL_RUN_FILE);
	const { repository, issue, attempt, started, pid, pushed, branch, run } = facts;
	if (
		!REPOSITORY_NAME.test(repository) ||
		!matchesRunFolder(name, facts) ||
		localRunText(facts) !== local ||
		facts.review ||
		facts.pushing ||
		!facts.branchOnRemote ||
		!FULL_COMMIT.test(pushed) ||
		branch !== branchName(issue)
	) {
		return "unpublished";
	}
	if (
		![issue, attempt, pid, started, now].every((n) => Number.isSafeInteger(n) && n > 0) ||
		runId({ repository: repository.split("/")[1] ?? "", issue, attempt, role: "builder" }) !== run
	) {
		return "identity";
	}
	if (processPresence(pid) !== "gone") {
		return "process";
	}
	const marker = fileIn(folder, OVER_FILE, 25);
	const over = Date.parse(marker.text.trim());
	if (!Number.isFinite(over) || over > now || marker.text !== `${new Date(over).toISOString()}\n`) {
		return "marker";
	}
	const result = readHandoff(fileIn(folder, RESULT_FILE, 1024 * 1024).text);
	if (result.role !== "builder" || !["ready", "ready-fast"].includes(result.outcome)) {
		return "handoff";
	}
	const file = fileIn(folder, PUBLICATION_RECEIPT, 128);
	const source = publicationSource(folder);
	if (!source || !confirmsPublication(file, source, local, started, over)) {
		return "receipt";
	}
	const completed = Number(file.text.split(" ")[2]);
	return {
		identity: { repository, issue, attempt, run, started, commit: pushed },
		completed,
		stamp: hash("sha256", JSON.stringify([source, marker.text, String(marker.info.ctimeNs), file.text])),
	};
}

function retained(attempt: Attempt, evidence: Evidence | undefined, stamp: string, target: Target) {
	if (!evidence) {
		return "missing-evidence";
	}
	const seen = evidence.attempt;
	if (
		seen.repository !== attempt.repository ||
		seen.issue !== attempt.issue ||
		seen.run !== attempt.run ||
		seen.attempt !== attempt.attempt ||
		seen.started !== attempt.started ||
		seen.commit !== attempt.commit
	) {
		return "identity";
	}
	if (evidence.remoteCommit !== attempt.commit) {
		return "remote";
	}
	if (evidence.checkoutHead !== attempt.commit || evidence.clean !== true) {
		return "dirty";
	}
	if (evidence.activeProcesses !== false) {
		return "process";
	}
	if (evidence.held !== false || evidence.locked !== false) {
		return "hold-or-lock";
	}
	if (evidence.pendingRecovery !== false || evidence.pendingExport !== false) {
		return "pending";
	}
	if (target.kind !== evidence.target.kind) {
		return "wrong-target";
	}
	if (
		target.kind === "cache" &&
		evidence.target.kind === "cache" &&
		(target.recipe !== evidence.target.recipe || target.path !== evidence.target.path)
	) {
		return "wrong-target";
	}
	if (evidence.disposable !== true || evidence.inventory !== stamp) {
		return "not-disposable";
	}
	return undefined;
}

function cleanCheckout(folder: RunFolder, git: Exec, attempt: Attempt, target: Target) {
	const checkout = privateFolder(folder.code);
	if (privateFolder(join(folder.code, ".git")).dev !== checkout.dev) {
		return false;
	}
	function query(...args: string[]) {
		const argv = [
			"--no-optional-locks",
			"--no-replace-objects",
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			...args,
		];
		const result = git({ argv, cwd: folder.code, timeoutMs: 5000 });
		return result.status === 0 && !result.stderr ? result.stdout : undefined;
	}
	if (target.kind === "cache" && target.path.startsWith("code/")) {
		const relative = target.path.slice(5);
		if (
			query("ls-files", "--cached", "-z", "--", relative) !== "" ||
			query("ls-tree", "-r", "-z", "HEAD", "--", relative) !== ""
		) {
			return false;
		}
	}
	const flags = query("ls-files", "-v", "-z");
	if (!flags || flags.split("\0").some((line) => line && !line.startsWith("H "))) {
		return false;
	}
	const ignored = target.kind === "work" ? ["--ignored=matching"] : [];
	return (
		query("rev-parse", "--verify", "HEAD") === `${attempt.commit}\n` &&
		query("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none", ...ignored) === ""
	);
}

function sameFile(file: string, info: BigIntStats) {
	const current = lstatSync(file, { ...EXACT, throwIfNoEntry: false });
	return current?.dev === info.dev && current.ino === info.ino && current.nlink === 1n;
}

function underLock(
	folder: RunFolder,
	name: string,
	now: number,
	target: Target,
	authority: RetentionAuthority,
	held: () => boolean,
	preview: boolean,
) {
	const evidence = publication(folder, name, now);
	if (typeof evidence === "string") {
		return evidence;
	}
	if (target.kind === "work" && now - evidence.completed < TWO_DAYS) {
		return "young";
	}
	const attempt = Object.freeze(evidence.identity);
	const lease = authority.acquire(attempt);
	if (!lease) {
		return "busy";
	}
	try {
		const owns = () => held() && lease.held() === true;
		if (!owns()) {
			return "busy";
		}
		const tree = retirementTree(folder, target);
		const why = retained(attempt, lease.inspect(attempt, target, tree.stamp), tree.stamp, target);
		if (why) {
			return why;
		}
		if (!owns() || !cleanCheckout(folder, lease.isolatedGit, attempt, target)) {
			return "dirty";
		}
		const after = publication(folder, name, now);
		if (typeof after === "string" || after.stamp !== evidence.stamp || !owns()) {
			return "changed";
		}
		return preview ? "eligible" : tree.remove(owns);
	} finally {
		lease.release();
	}
}

function eligible(
	root: string,
	name: string,
	now: number,
	target: Target,
	authority: RetentionAuthority,
	preview: boolean,
) {
	const folder = runFolderOf(root, name);
	const device = privateFolder(root).dev;
	if (
		name.startsWith(".") ||
		privateFolder(folder.root).dev !== device ||
		privateFolder(folder.record).dev !== device
	) {
		return "identity";
	}
	if (readdirSync(folder.root).some((entry) => entry.startsWith(".retiring-"))) {
		return "interrupted";
	}
	if (!lstatSync(folder.work, { throwIfNoEntry: false })) {
		return "work-absent";
	}
	if (!lstatSync(join(folder.record, PUBLICATION_RECEIPT), { throwIfNoEntry: false })) {
		return "no-receipt";
	}
	const file = join(folder.record, ".retirement");
	if (lstatSync(file, { throwIfNoEntry: false })) {
		return "busy";
	}
	if (preview) {
		return underLock(
			folder,
			name,
			now,
			Object.freeze({ ...target }),
			authority,
			() => !lstatSync(file, { throwIfNoEntry: false }),
			true,
		);
	}
	const fd = openSync(file, "wx", 0o600);
	const info = fstatSync(fd, EXACT);
	try {
		return underLock(folder, name, now, Object.freeze({ ...target }), authority, () => sameFile(file, info), false);
	} finally {
		closeSync(fd);
		if (sameFile(file, info)) {
			unlinkSync(file);
		}
	}
}

function available(root: string) {
	try {
		return readDisk(root).available;
	} catch {
		return null;
	}
}

export function retire(
	root: string,
	name: string,
	now: number,
	target: Target,
	authority: RetentionAuthority,
	mode: "preview" | "apply" = "preview",
) {
	const before = available(root);
	let result = "unverified";
	try {
		if (before !== null) {
			result = eligible(root, name, now, target, authority, mode !== "apply");
		}
	} catch {
		result = "unverified";
	}
	const after = available(root);
	return {
		result,
		before: before?.toString() ?? null,
		after: after?.toString() ?? null,
		change: before === null || after === null ? null : String(after - before),
	};
}
