import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { approvalBeforeBaseMerges } from "../host/approval.ts";
import { execOf } from "../host/exec.ts";
import { branchWithMergesOfTheBase } from "./merges-world.ts";
import { copyOfRemoteWithFirstCommit, IDENTITY } from "./repository-templates.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

test("only clean base advances preserve the exact approved patch, even with a stale mirror", () => {
	const root = tempFolderOfATest("limen-proof-");
	const cloneUrl = join(root, "remote.git");
	const folder = join(root, "copy.git");
	copyOfRemoteWithFirstCommit(cloneUrl);
	copyOfRemoteWithFirstCommit(folder);
	const lines: string[] = [];
	const source = { git: execOf("git"), cloneUrl, localCopy: { folder, say: (line: string) => lines.push(line) } };
	const { approved, base, head, git, commit } = branchWithMergesOfTheBase(cloneUrl, ["as-git-makes-it"]);
	const approvals = [{ commit: approved, byReviewer: true }];
	const proof = (tip: string, main = base) => approvalBeforeBaseMerges(source, tip, main, approvals);
	assert.deepEqual(proof(head), { base, ...approvals[0] }, lines.join("\n"));
	const changed = commit("hello.txt", "different\n", "Change reviewed text");
	const editedMerge = git(
		...IDENTITY,
		"commit-tree",
		`${changed}^{tree}`,
		"-p",
		approved,
		"-p",
		base,
		"-m",
		"Merge main",
	);
	git("push", "-q", "origin", "HEAD", `${editedMerge}:refs/heads/edited`);
	assert.equal(proof(changed), undefined, "a normal edit");
	assert.equal(proof(editedMerge), undefined, "an edit inside a two-parent merge");
	git("switch", "-q", "main");
	const later = commit("later.txt", "new\n", "Advance main again");
	git("push", "-q", "origin", "main");
	assert.deepEqual(proof(head, later), { base: later, ...approvals[0] });
	git("switch", "-q", "-c", "side", "main~2");
	const side = commit("side.txt", "side\n", "Start a different branch");
	git(...IDENTITY, "merge", "-q", "--no-edit", "main");
	const other = git("rev-parse", "HEAD");
	git("push", "-q", "origin", "side");
	assert.equal(proof(head, other), undefined, "reachable only through another branch merged into the base");
	assert.equal(proof(head, side), undefined, "not even an ancestor of the base");
	assert.deepEqual(lines, []);
});

test("a base edit far from the approved hunk of the same file leaves the patch intact", () => {
	const cloneUrl = tempFolderOfATest("limen-hunks-");
	copyOfRemoteWithFirstCommit(cloneUrl);
	const { git, commit } = branchWithMergesOfTheBase(cloneUrl, []);
	git("switch", "-q", "main");
	const lines = "1\n2\n3\n4\n5\n6\n7\n8\n";
	const steps = lines.repeat(3);
	commit("README.md", steps, "Add steps");
	git("switch", "-q", "-c", "topic");
	const approved = commit("README.md", `${lines}9\n${lines}${lines}`, "Add step to first section");
	git("switch", "-q", "main");
	const base = commit("README.md", `0\n${steps}`, "Add first step");
	git("switch", "-q", "topic");
	git(...IDENTITY, "merge", "-q", "--no-edit", "main");
	const head = git("rev-parse", "HEAD");
	git("push", "-q", "origin", "main", "topic");
	const source = { git: execOf("git"), cloneUrl, localCopy: { folder: cloneUrl, say: assert.fail } };
	const approval = { commit: approved, byReviewer: false };
	assert.deepEqual(approvalBeforeBaseMerges(source, head, base, [approval]), { base, ...approval });
	const changed = commit("README.md", `0\n${lines}${lines}9\n${lines}`, "Move the same hunk to a different section");
	const moved = git(...IDENTITY, "commit-tree", `${changed}^{tree}`, "-p", approved, "-p", base, "-m", "Merge main");
	git("push", "-q", "origin", `${moved}:refs/heads/moved`);
	const patchId = (tip: string) =>
		source.git({ argv: ["patch-id", "--verbatim"], cwd: cloneUrl, stdin: `${git("diff", base, tip)}\n` }).stdout;
	assert.ok(patchId(head));
	assert.equal(patchId(head), patchId(moved), "patch ID alone would accept the edit");
	assert.equal(approvalBeforeBaseMerges(source, moved, base, [approval]), undefined);
});

test("a conflict-free merge that drops the PR patch because main now includes it loses approval", () => {
	const cloneUrl = tempFolderOfATest("limen-absorbed-");
	copyOfRemoteWithFirstCommit(cloneUrl);
	const { approved, git, commit } = branchWithMergesOfTheBase(cloneUrl, []);
	git("switch", "-q", "main");
	const base = commit("hello.txt", "hello\n", "Add the same file independently");
	git("switch", "-q", "run/7");
	git(...IDENTITY, "merge", "--no-ff", "-q", "--no-edit", "main");
	const head = git("rev-parse", "HEAD");
	git("push", "-q", "origin", "main", "run/7");
	const source = { git: execOf("git"), cloneUrl, localCopy: { folder: cloneUrl, say: assert.fail } };
	assert.equal(approvalBeforeBaseMerges(source, head, base, [{ commit: approved, byReviewer: false }]), undefined);
});
