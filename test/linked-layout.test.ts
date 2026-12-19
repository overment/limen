import assert from "node:assert/strict";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	realpathSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { linkedFingerprint } from "../host/linked-layout.ts";
import { privateInventory } from "../host/private-inventory.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

function sample() {
	const root = realpathSync(tempFolderOfATest("private-layout-"));
	const source = join(root, "seed");
	const file = join(source, "pkg", "index.js");
	mkdirSync(join(source, "pkg"), { recursive: true });
	writeFileSync(file, "module.exports = 7");
	return { root, source, file };
}

test("only direct links to ordinary names in this inventory qualify", () => {
	const { root, source, file } = sample();
	const alias = join(source, "pkg", "alias");
	writeFileSync(join(root, "outside"), "not part of the layout");
	symlinkSync("pkg", join(source, "other"));
	for (const target of [
		file,
		"../../outside",
		"../../seed/pkg/index.js",
		"missing",
		"INDEX.js",
		"../pkg",
		"../other",
		"../other/index.js",
		"../other/../pkg/index.js",
		"alias",
		".",
		"..",
	]) {
		symlinkSync(target, alias);
		assert.throws(() => linkedFingerprint(source), target);
		unlinkSync(alias);
	}
	symlinkSync("index.js", alias);
	assert.match(linkedFingerprint(source), /^[0-9a-f]{64}$/);
	assert.throws(() => privateInventory(source));
});

test("linked fingerprints bind the format, permissions, timestamps and directory membership", () => {
	const { source, file } = sample();
	chmodSync(file, 0o644);
	utimesSync(file, 1234567800, 1234567800);
	const original = linkedFingerprint(source);
	assert.notEqual(original, privateInventory(source).fingerprint);
	chmodSync(file, 0o755);
	assert.notEqual(linkedFingerprint(source), original);
	chmodSync(file, 0o644);
	utimesSync(file, 1234567900, 1234567900);
	assert.notEqual(linkedFingerprint(source), original);
	utimesSync(file, 1234567800, 1234567800);
	assert.equal(linkedFingerprint(source), original);
	mkdirSync(join(source, "empty"));
	assert.notEqual(linkedFingerprint(source), original);
});

test("the large layout still rejects unsafe names, hard links and oversized files", () => {
	const { source, file } = sample();
	const other = join(source, "another");
	linkSync(file, other);
	assert.throws(() => linkedFingerprint(source));
	unlinkSync(other);
	for (const name of [".GIT", "unknown\\file", "bad\nname"]) {
		const entry = join(source, name);
		writeFileSync(entry, "text");
		assert.throws(() => linkedFingerprint(source));
		unlinkSync(entry);
	}
	chmodSync(file, 0o444);
	assert.throws(() => linkedFingerprint(source));
	chmodSync(file, 0o644);
	truncateSync(file, 160 * 1024 ** 2 + 1);
	assert.throws(() => linkedFingerprint(source));
});
