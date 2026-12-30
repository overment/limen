import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gitOfLocks, type LockPlace, openLocks, writeWithALease } from "../github/claim.ts";
import { branchName } from "../github/names.ts";
import { FULL_COMMIT } from "./build.ts";
import { succeeded } from "./exec.ts";
import type { Combination } from "./landing-integrator.ts";
import type { ActionOf } from "./tick-state.ts";

type Git = (...args: string[]) => Promise<string>;

function insertion(original: readonly string[], changed: readonly string[]) {
	const length = changed.length - original.length;
	if (length <= 0) {
		return;
	}
	let at = 0;
	while (at < original.length && original[at] === changed[at]) {
		at++;
	}
	if (original.slice(at).every((line, i) => line === changed[at + length + i])) {
		return { at, lines: changed.slice(at, at + length) };
	}
}

async function document(raw: Git, commit: string, path: string, mayBeNew = false) {
	const entry = await raw("ls-tree", commit, "--", path);
	if (!entry && mayBeNew) {
		return [];
	}
	if (!entry.startsWith("100644 blob ")) {
		return;
	}
	const text = await raw("cat-file", "blob", `${commit}:${path}`);
	if (text.includes("\0") || text.includes("\ufffd") || (text && !text.endsWith("\n"))) {
		return;
	}
	return text.split("\n").slice(0, -1);
}

export async function additiveDocument(
	raw: Git,
	{ head, pullRequest }: ActionOf<"merge">,
): Promise<Combination | undefined> {
	const base = (await raw("merge-base", "--all", "HEAD", head)).trim();
	if (!FULL_COMMIT.test(base)) {
		return;
	}
	const paths = await raw("diff", "--no-renames", "--name-only", "-z", base, head);
	if (!/^(?:[\w-]+\/)*[\w.-]+\.md\0$/.test(paths)) {
		return;
	}
	const path = paths.slice(0, -1);
	const original = await document(raw, base, path, true);
	const left = await document(raw, "HEAD", path);
	const right = await document(raw, head, path);
	if (!original || !left || !right) {
		return;
	}
	const first = insertion(original, left);
	const second = insertion(original, right);
	if (!first || !second || first.at !== second.at) {
		return;
	}
	const lines = left.toSpliced(first.at + first.lines.length, 0, ...second.lines);
	const tree = (await raw("rev-parse", "HEAD^{tree}")).trim();
	return { pullRequest, path, tree, text: `${lines.join("\n")}\n` };
}

export function publishCombination(
	locks: LockPlace,
	base: string,
	{ issue, head, pullRequest }: ActionOf<"merge">,
	combination: Combination,
	confirm: () => void,
) {
	const folder = mkdtempSync(join(locks.folder, "resolution-"));
	try {
		const place = openLocks({ ...locks, folder });
		const git = (args: string[], input?: string) =>
			succeeded(gitOfLocks(place, args, input), "landing resolution").trim();
		const branch = `refs/heads/${branchName(issue)}`;
		git(["fetch", "--quiet", "--no-tags", "--depth=1", place.remote, base, head]);
		if (git(["rev-parse", `${base}^{tree}`]) !== combination.tree) {
			throw Error("The landed tree differs from the checked tree");
		}
		git(["read-tree", base]);
		const blob = git(["hash-object", "-w", "--stdin"], combination.text);
		git(["update-index", "--cacheinfo", "100644", blob, combination.path]);
		const tree = git(["write-tree"]);
		const message = `Merge the default branch into #${pullRequest} keeping both additions to ${combination.path}`;
		const commit = git(["commit-tree", tree, "-p", head, "-p", base, "-m", message]);
		confirm();
		if (writeWithALease(place, branch, head, commit).lock !== "written") {
			throw Error(`Branch of #${pullRequest} moved before resolution`);
		}
		return commit;
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}
