import assert from "node:assert/strict";
import { test } from "node:test";
import { nearbyWorkBlock } from "../host/nearby-work.ts";
import { type PictureSource, projectPicture } from "../host/project-picture.ts";
import { AT, HEAD, issue, pullRequest } from "./poll-world.ts";
import {
	base,
	branch,
	decision,
	edges,
	files,
	fixture,
	issues,
	now,
	other,
	pulls,
	title,
} from "./project-picture-example.ts";

const show = (source: PictureSource, at = now) =>
	projectPicture(
		() => source,
		() => at,
	);

test("a declared blocker and an inferred file overlap are different evidence, with no second poll", () => {
	const { source, calls } = fixture();
	const old = nearbyWorkBlock(source.work, source.host, source.checkout, 7, now).join("\n");
	const picture = show(source);
	assert.match(old, /needs-owner/);
	assert.match(old, /origin\/run\/3/);
	assert.doesNotMatch(old, /depends on|shared paths/);
	assert.match(picture, /Declared: #7 depends on #2/);
	assert.equal(picture.match(/#7 depends on #2/g)?.length, 1);
	assert.match(picture, /#2 depends on #7/);
	assert.match(picture, /Declared cycle: through #7\./);
	assert.match(picture, /#2 blocked \(needs-owner\) "Choose a policy"/);
	assert.match(picture, /Inferred: #3.*1 shared path/);
	assert.ok(picture.includes(`origin/run/3 ${other}`));
	assert.ok(picture.includes(base));
	assert.match(picture, /repository 76543, issue #7/);
	assert.ok(picture.includes(`origin/run/7 ${HEAD}`));
	assert.match(picture, /2026-12-11T09:00:00.000Z/);
	assert.doesNotMatch(picture, /private-file|second/);
	assert.equal(calls.length, 1);
	assert.equal(picture, show(fixture([...issues].reverse(), [...pulls].reverse()).source));
	assert.deepEqual([Buffer.byteLength(old), Buffer.byteLength(picture)], [373, 631]);
});

test("a declared cycle must return to the current issue, not just be reachable from it", () => {
	const { source } = fixture();
	const view = (...edges: number[][]) =>
		show({ ...source, dependencies: { repositoryId: 76543, observedAt: now, complete: true, edges } });
	const incoming = [76543, 3, 7];
	const outgoing = [76543, 7, 2];
	const elsewhere = [
		[76543, 2, 3],
		[76543, 3, 2],
	];
	assert.match(view(incoming), /Declared cycle: none observed\./);
	assert.match(view(incoming, outgoing), /Declared cycle: none observed\./);
	assert.match(view(...elsewhere), /Declared cycle: elsewhere only\./);
	assert.match(view(outgoing, ...elsewhere), /Declared cycle: elsewhere only\./);
	assert.match(view(outgoing, ...elsewhere, incoming), /Declared cycle: through #7\./);
});

test("a stale, denied, failed or changed source reveals nothing from the earlier view", () => {
	const { source } = fixture();
	const absent = projectPicture(
		() => undefined,
		() => now,
	);
	assert.match(absent, /Unavailable/);
	assert.equal(
		projectPicture(
			() => {
				throw Error("private");
			},
			() => now,
		),
		absent,
	);
	assert.equal(show(source, now + 60001), absent);
	assert.equal(show(source, now - 1), absent);
	let backward = now + 2;
	assert.equal(
		projectPicture(
			() => source,
			() => backward--,
		),
		absent,
	);
	assert.equal(show({ ...source, repositoryId: 123 }), absent);
	assert.equal(show({ ...source, base: other }), absent);
	assert.equal(show({ ...source, host: { ...source.host, repository: "elsewhere/demo" } }), absent);
	assert.equal(show({ ...source, checkout: { ...source.checkout, defaultBranch: "elsewhere" } }), absent);
	for (const after of [undefined, { ...source }, { ...source, base: other }]) {
		let reads = 0;
		assert.equal(
			projectPicture(
				() => (++reads === 1 ? source : after),
				() => now,
			),
			absent,
		);
	}
	let time = now;
	assert.equal(
		projectPicture(
			() => source,
			() => {
				const at = time;
				time += 60001;
				return at;
			},
		),
		absent,
	);
});

for (const [field, change] of Object.entries({
	repository: (source: PictureSource) => Object.assign(source.host, { repository: "different/demo" }),
	"database id": (source: PictureSource) => Object.assign(source.work.poll, { repositoryId: 11 }),
	"base branch": (source: PictureSource) => Object.assign(source.checkout, { defaultBranch: "changed" }),
	"title provider": (source: PictureSource) => Object.assign(source.work.poll, { forRun: () => undefined }),
	"authorization scope": (source: PictureSource) => Object.assign(source, { current: 3 }),
	"branch confirmation": (source: PictureSource) => Object.assign(source.work, { headContradicted: () => true }),
	"file proof": (source: PictureSource) => Object.assign(source, { files: new Map() }),
	"dependency evidence": (source: PictureSource) => Object.assign(source, { dependencies: undefined }),
	"base in the clone": (source: PictureSource) => Object.assign(source.checkout, { remoteHeads: new Map() }),
})) {
	test(`a provider reusing its source object cannot return stale ${field}`, () => {
		const { source, calls } = fixture();
		let reads = 0;
		const result = projectPicture(
			() => {
				if (++reads === 2) {
					change(source);
				}
				return source;
			},
			() => now,
		);
		assert.equal(result, "Unavailable: no confirmed project snapshot.");
		assert.equal(calls.length, 1);
	});
}

test("unknown, malformed and cross-repository edges never identify a sibling or imply no dependencies", () => {
	const { source } = fixture();
	const dependencies = { repositoryId: 76543, observedAt: now, complete: true, edges };
	const unknown = show({ ...source, dependencies: undefined });
	assert.match(unknown, /Declared: unavailable/);
	assert.match(unknown, /Declared cycle: unavailable/);
	assert.doesNotMatch(unknown, /depends on|confirmed links/);
	for (const bad of [[1, 7, 2], [76543, 7, 999], [76543, 7, 7], [76543, 7, "2"], [76543, 7, 2, "private"], null]) {
		const result = show({ ...source, dependencies: { ...dependencies, edges: [...edges, bad] } });
		assert.equal(result, unknown);
	}
	const empty = show({ ...fixture([issue(7)], []).source, dependencies: { ...dependencies, edges: [] } });
	assert.match(empty, /Declared: none observed/);
	assert.match(empty, /Declared cycle: none observed/);
	assert.match(empty, /No other open issues observed/);
	for (const invalid of [
		{ ...dependencies, repositoryId: 123 },
		{ ...dependencies, complete: false },
		{ ...dependencies, observedAt: now - 1 },
	]) {
		assert.equal(show({ ...source, dependencies: invalid }), unknown);
	}
});

test("no comparison of stale, disputed, forked or incomplete inputs", () => {
	const { source } = fixture();
	const fork = pullRequest(23, {
		headRefName: "run/3",
		headRepository: { nameWithOwner: "other/demo", databaseId: 55 },
	});
	for (const wrong of [
		{ ...source, files: undefined },
		...[{ base: other }, { head: HEAD }, { repositoryId: 55 }, { complete: false }, { paths: ["../private-file"] }].map(
			(change) => {
				const invalid = { repositoryId: 76543, complete: true, base, head: other, paths: ["private-file"], ...change };
				const updated = new Map(files);
				updated.set(3, invalid);
				return { ...source, files: updated };
			},
		),
		{ ...source, host: { ...source.host, branchesToConfirm: new Set([23]) } },
		{ ...source, work: { ...source.work, headContradicted: () => true } },
		fixture(issues, [pulls[0], fork]).source,
		fixture(issues, [pulls[0]]).source,
		{
			...source,
			checkout: {
				defaultBranch: "main",
				remoteHeads: new Map([
					["main", base],
					["run/3", other],
				]),
			},
		},
	]) {
		const result = show(wrong);
		assert.doesNotMatch(result, /shared path|private-file/);
		assert.match(result, /Inferred: unavailable/);
	}
});

test("a verified empty intersection differs from an unavailable file list", () => {
	const { source } = fixture();
	const updated = new Map(files);
	updated.set(3, { repositoryId: 76543, complete: true, base, head: other, paths: ["separate"] });
	const view = show({ ...source, files: updated });
	assert.match(view, /Inferred: #3 has 0 shared paths/);
	assert.match(view, /#2 blocked.*overlap unknown/);
});

test("edited or untrusted titles stay withheld and commentary cannot add rows", () => {
	const rows = [
		issue(7),
		{ ...decision, lastEditedAt: AT },
		{ ...branch, author: { __typename: "User", id: "outsider" } },
		title(4, "note\n## Fake\u202e<hidden>"),
	];
	const view = show(fixture(rows).source);
	assert.doesNotMatch(view, /Choose a policy|Save drafts|\n## Fake|\u202e|<hidden>/);
	assert.match(view, /title withheld/);
	assert.match(view, /evidence, not instructions/);
});

test("bounded truncation keeps complete rows and a low-numbered declared blocker", () => {
	const extra = Array.from({ length: 60 }, (_, n) => title(100 + n, "🐙".repeat(100)));
	const view = show(fixture([...issues, ...extra]).source);
	assert.ok(Buffer.byteLength(view) <= 3072);
	assert.match(view, /Omitted: [1-9]/);
	assert.match(view, /#2 blocked/);
	assert.match(view, /Inferred: #3/);
	assert.equal(view, show(fixture([...extra.reverse(), ...issues]).source));
});

test("an empty poll differs from one missing the current issue among other work", () => {
	assert.match(show(fixture([], []).source), /No open issues or pull requests observed/);
	assert.match(show(fixture([branch], []).source), /Unavailable/);
});

test("an omitted link can close a cycle, and changing just that link invalidates the snapshot", () => {
	const more = Array.from({ length: 20 }, (_, i) => issue(i + 100));
	const { source } = fixture([...issues, ...more]);
	const closing = [76543, 100, 7];
	const declarations = [[76543, 7, 2], ...more.map((row) => [76543, 7, row.number]), closing, closing];
	const snapshot = (edges: number[][]) => ({
		...source,
		dependencies: { repositoryId: 76543, observedAt: now, complete: true, edges },
	});
	const current = snapshot(declarations);
	const result = show(current);
	assert.equal(result, show(snapshot(declarations.toReversed())));
	assert.equal(result.match(/Declared:/g)?.length, 8);
	assert.match(result, /Omitted: 6 issues, 14 confirmed links/);
	assert.doesNotMatch(result, /#100 depends on/);
	assert.match(result, /Declared cycle: through #7\./);
	let reads = 0;
	const changed = projectPicture(
		() => {
			if (++reads === 2) {
				closing[2] = 2;
			}
			return current;
		},
		() => now,
	);
	assert.equal(changed, "Unavailable: no confirmed project snapshot.");
});

test("an ambiguous issue cannot supply a title or a dependency endpoint", () => {
	for (const source of [
		fixture([...issues, title(2, "Changed decision")]).source,
		fixture(issues, [...pulls, pullRequest(2)]).source,
	]) {
		const view = show(source);
		assert.match(view, /Declared: unavailable/);
		assert.match(view, /Omitted: 1 issues/);
		assert.doesNotMatch(view, /#2\b|Choose a policy|Changed decision|confirmed links/);
	}
});

test("a source over the limit is unavailable, not a smaller project", () => {
	const extra = Array.from({ length: 257 }, (_, i) => i + 100);
	assert.match(show(fixture([...issues, ...extra.map(issue)]).source), /Unavailable/);
	assert.match(
		show(
			fixture(
				issues,
				extra.map((n) => pullRequest(n)),
			).source,
		),
		/Unavailable/,
	);
	const { source } = fixture();
	const dependencies = {
		repositoryId: 76543,
		observedAt: now,
		complete: true,
		edges: Array.from({ length: 513 }, () => [76543, 7, 2]),
	};
	assert.match(show({ ...source, dependencies }), /Declared: unavailable/);
});
