import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { linkedFingerprint, mountedFingerprint } from "../host/linked-layout.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const outputs = ["packages", "apps/web/packages"];
const alias = "packages/@team/web";
const workspaceLinks = [{ path: alias, target: "apps/web" }];
const plan = { outputs, workspaceLinks };

function sample() {
	const root = realpathSync(tempFolderOfATest("private-mounts-"));
	mkdirSync(join(root, "packages/@team"), { recursive: true });
	mkdirSync(join(root, "apps/web/packages"), { recursive: true });
	writeFileSync(join(root, "packages/tool"), "tool");
	symlinkSync("../../../packages/tool", join(root, "apps/web/packages/tool"));
	symlinkSync("../../apps/web", join(root, alias));
	return root;
}

test("a mounted seed binds both outputs and the exact workspace alias, independent of plan order", () => {
	const root = sample();
	const before = mountedFingerprint(root, plan);
	assert.notEqual(before, linkedFingerprint(root));
	assert.equal(mountedFingerprint(root, { ...plan, outputs: outputs.toReversed() }), before);
	writeFileSync(join(root, "apps/web/packages/second"), "second");
	assert.notEqual(mountedFingerprint(root, plan), before);
	assert.throws(() => mountedFingerprint(root, { outputs, workspaceLinks: [] }));
	assert.throws(() => mountedFingerprint(root, { ...plan, outputs: ["packages", "apps/web"] }));
});

test("even an ordinary file or empty folder outside the approved output roots blocks the entire seed", () => {
	const root = sample();
	for (const name of ["manifest", "apps/web/manifest", "apps/manifest"]) {
		const file = join(root, name);
		writeFileSync(file, "not a dependency");
		assert.throws(() => mountedFingerprint(root, plan));
		unlinkSync(file);
	}
	mkdirSync(join(root, "apps/other"));
	assert.throws(() => mountedFingerprint(root, plan));
});

test("a tracked parent is never an implicit link target and root aliases cannot stand in for directories", () => {
	const root = sample();
	const file = join(root, alias);
	unlinkSync(file);
	assert.throws(() => mountedFingerprint(root, plan));
	for (const target of ["../../apps", "../tool", "../../../outside"]) {
		symlinkSync(target, file);
		assert.throws(() => mountedFingerprint(root, plan));
		unlinkSync(file);
	}
	symlinkSync("../../apps/web", file);
	symlinkSync("apps/web/packages", join(root, "extra"));
	assert.throws(() => mountedFingerprint(root, { ...plan, outputs: [...outputs, "extra"] }));
});

test("incomplete, overlapping, case-aliased and unbounded mount requests are refused before reading files", () => {
	const root = sample();
	const many = Array.from({ length: 17 }, (_, index) => `packages-${index}`);
	for (const paths of [[], many, [...outputs, "apps"], [...outputs, "apps/Web/other"], ["../escape"], [".git"]]) {
		assert.throws(() => mountedFingerprint(root, { ...plan, outputs: paths }), /Invalid private mounts/);
	}
	for (const path of ["apps/web", "unknown/tool", "packages/../escape", "packages"]) {
		const invalid = { outputs, workspaceLinks: [{ path, target: "apps/web" }] };
		assert.throws(() => mountedFingerprint(root, invalid), /Invalid workspace link/);
	}
	assert.throws(() => mountedFingerprint(root, { outputs, workspaceLinks: [...workspaceLinks, ...workspaceLinks] }));
});
