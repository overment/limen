import assert from "node:assert/strict";
import { test } from "node:test";
import { type FailingWriters, repositoriesWithAWriter } from "../host/watch-hosts.ts";

const WORKS = { aHostOfTheRepository: true };

test("a writer that keeps failing prints one line when it starts to fail, one when its reason changes, and one when it works again", () => {
	const failing: FailingWriters = new Map();
	const lines: string[] = [];
	const tick = (beta: object | string) =>
		repositoriesWithAWriter(
			["octo/alpha", "rook/beta"],
			new Map([
				["octo/alpha", WORKS],
				["rook/beta", beta],
			]),
			failing,
			(line) => lines.push(line),
		);
	assert.deepEqual(tick("no installation"), ["octo/alpha"]);
	assert.deepEqual(tick("no installation"), ["octo/alpha"]);
	assert.deepEqual(tick("no key"), ["octo/alpha"]);
	assert.deepEqual(tick(WORKS), ["octo/alpha", "rook/beta"]);
	assert.deepEqual(tick(WORKS), ["octo/alpha", "rook/beta"]);
	assert.deepEqual(lines, [
		"rook/beta: skipped in each tick until its writer works: no installation",
		"rook/beta: skipped in each tick until its writer works: no key",
		"rook/beta: its writer works again, so each tick reads it again.",
	]);
});
