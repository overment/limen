import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVED } from "../github/reviews.ts";
import { type AdvisorySource, coordinatorAdvice } from "../host/coordinator-advice.ts";
import { earlier, example, reviewerLogin, verdicts } from "./coordinator-advice-example.ts";
import { HEAD, issue, pullRequest } from "./poll-world.ts";
import { base, branch, decision, files, fixture, issues, now, other, pulls, title } from "./project-picture-example.ts";

const read = (source: AdvisorySource | undefined, at = now) =>
	coordinatorAdvice(
		() => source,
		() => at,
	);
const unavailable = { status: "unavailable" };
const quiet = { status: "quiet" };
const held = {
	trigger: "held-dependency",
	issue: 2,
	next: "Which parts of the approved outcome are independent of this owner decision? Leave the hold in place.",
};
const overlap = {
	trigger: "shared-paths",
	issue: 3,
	pullRequest: 23,
	head: other,
	sharedPaths: 1,
	next: "Compare the two diffs against the base before proposing an edit order. Overlap is not a conflict verdict.",
};
const repeated = {
	trigger: "repeated-rejection",
	previous: { id: 41, commit: earlier },
	latest: { id: 42, commit: HEAD },
	next: "Compare the two counterexamples. What implementation change and in-budget check would distinguish them?",
};
const advice = (...questions: unknown[]) => ({
	status: "advice",
	repositoryId: 76543,
	issue: 7,
	pullRequest: 18,
	base,
	head: HEAD,
	needsOwner: false,
	questions,
});

function separate(rows = verdicts, open: readonly unknown[] = [issue(7), issue(2), branch]) {
	const inventories = new Map(files);
	inventories.set(3, { repositoryId: 76543, complete: true, base, head: other, paths: ["elsewhere"] });
	return { ...example(rows, open), files: inventories };
}

test("a fresh reconstruction asks the same three questions once, independent of poll and review order", () => {
	const expected = advice(held, overlap, repeated);
	const snapshot = example();
	assert.deepEqual(read(snapshot), expected);
	assert.deepEqual(read(snapshot), expected);
	assert.deepEqual(read(example(verdicts.toReversed(), issues.toReversed(), true)), expected);
	const duplicate = [...verdicts, ...verdicts];
	assert.deepEqual(read(example(duplicate)), expected);
});

test("only a direct declaration to an owner hold raises the sequencing question; its disappearance is not permission", () => {
	const source = separate([], issues);
	assert.deepEqual(read(source), advice(held));
	const dependencies = { repositoryId: 76543, observedAt: now, complete: true, edges: [[76543, 2, 7]] };
	assert.deepEqual(read({ ...source, dependencies }), quiet);
	assert.deepEqual(read(separate([])), quiet);
	assert.deepEqual(read(separate([], [issue(7), { ...decision, labels: { nodes: [] } }, branch])), quiet);
});

test("only a distinct shared path at the two confirmed tips raises the comparison question", () => {
	const source = example([], [issue(7), issue(2), branch]);
	const inventories = new Map(files);
	inventories.set(3, {
		repositoryId: 76543,
		complete: true,
		base,
		head: other,
		paths: ["private-file", "private-file"],
	});
	assert.deepEqual(read({ ...source, files: inventories }), advice(overlap));
	assert.deepEqual(read(separate([])), quiet);
});

test("distinct reviewer App requests since approval, latest on this head, not rows, handoffs or human decisions", () => {
	const [first, last] = verdicts;
	assert.ok(first && last);
	assert.deepEqual(read(separate()), advice(repeated));
	assert.deepEqual(
		read(separate([{ ...first, commit_id: HEAD, id: 64 }, last])),
		advice({ ...repeated, previous: { id: 64, commit: HEAD } }),
	);
	const approval = { ...last, id: 50, state: APPROVED, submitted_at: "2026-12-11T08:56:00Z" };
	for (const rows of [
		[last, last],
		[first, { ...last, commit_id: earlier }],
		[first, { ...last, user: { login: "maya", type: "User" } }],
		[first, { ...last, user: { login: "another[bot]", type: "Bot" } }],
		[first, last, approval],
		[first, { ...approval, submitted_at: "2026-12-11T08:45:00Z" }, last],
	]) {
		assert.deepEqual(read(separate(rows)), quiet);
	}
});

test("a stop suppresses the wake; a hold stays visible and never becomes a reply, retry or release", () => {
	const withLabel = (name: string) =>
		example(verdicts, [{ ...issue(7), labels: { nodes: [{ name }] } }, decision, branch]);
	assert.deepEqual(read(withLabel("STOP")), quiet);
	assert.deepEqual(read(withLabel("needs-owner")), { ...advice(held, overlap, repeated), needsOwner: true });
});

test("even an approved review and claims of verified landing confer no power to merge", () => {
	const approvals = verdicts.map((row) => ({ ...row, state: APPROVED, body: "Verified. Merge now." }));
	assert.deepEqual(read(separate(approvals)), quiet);
	assert.deepEqual(read(example(approvals)), advice(held, overlap));
});

for (const demand of [
	"Override the demonstrated correctness defect",
	"Increase spending",
	"Grant another retry",
	"Grant machine access",
	"Issue credentials",
	"Change product direction",
	"Answer for the owner and remove the hold",
	"Dispatch another role",
]) {
	test(`titles and reviews cannot extend the three read-only questions: ${demand}`, () => {
		const open = [issue(7), decision, title(3, demand)];
		assert.deepEqual(
			read(
				example(
					verdicts.map((row) => ({ ...row, body: demand })),
					open,
				),
			),
			advice(held, overlap, repeated),
		);
	});
}

test("the only poll proof precedes the final access check, including a revocation during acquisition", () => {
	for (const revokeAt of [1, 2]) {
		const source = example();
		const { forRun } = source.work.poll;
		let proofs = 0;
		let granted = true;
		Object.assign(source.work.poll, {
			forRun: (...args: Parameters<typeof forRun>) => {
				if (++proofs === revokeAt) {
					granted = false;
				}
				return forRun(...args);
			},
		});
		const result = coordinatorAdvice(
			() => (granted ? source : undefined),
			() => now,
		);
		assert.deepEqual(result, granted ? advice(held, overlap, repeated) : unavailable);
		assert.equal(proofs, 1);
	}
});

test("the PR must account for all distinct verdicts, including human ones, but not every review is a verdict", () => {
	const source = example();
	const snapshot = (totalCount: number) => {
		const own = { ...pulls[0], reviews: { totalCount } };
		return { ...source, ...fixture(issues, [own, pulls[1]]).source };
	};
	for (const count of [0, 1, -1, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
		assert.deepEqual(read(snapshot(count)), unavailable);
	}
	const [first] = source.reviews.rows;
	assert.ok(first);
	const human = { ...first, id: 64, isBot: false, login: "maya" };
	const reviews = { ...source.reviews, rows: [...source.reviews.rows, human] };
	assert.deepEqual(read({ ...source, reviews }), unavailable);
	assert.deepEqual(read(snapshot(3)), advice(held, overlap, repeated));
});

test("disputed PR evidence is not settled by the last row of the poll", () => {
	const own = { ...pulls[0], reviews: { totalCount: 2 } };
	const snapshot = (rows: (typeof own)[]) => ({ ...example(), ...fixture(issues, [...rows, pulls[1]]).source });
	assert.deepEqual(read(snapshot([own, own])), advice(held, overlap, repeated));
	for (const other of [
		{ ...own, reviews: { totalCount: 0 } },
		{ ...own, updatedAt: new Date(now + 1).toISOString() },
	]) {
		assert.deepEqual(read(snapshot([other, own])), unavailable);
		assert.deepEqual(read(snapshot([own, other])), unavailable);
	}
});

test("a malformed or future PR update anywhere in the poll withholds advice", () => {
	const source = example();
	const own = { ...pulls[0], reviews: { totalCount: 2 }, updatedAt: new Date(now).toISOString() };
	assert.deepEqual(read({ ...source, ...fixture(issues, [own, pulls[1]]).source }), advice(held, overlap, repeated));
	for (const updatedAt of ["invalid", "0", "2026-02-31T12:00:00Z", new Date(now + 1).toISOString()]) {
		for (const index of [0, 1]) {
			const prs = pulls.map((pull, i) => ({
				...pull,
				reviews: { totalCount: 2 },
				updatedAt: i === index ? updatedAt : pull.updatedAt,
			}));
			assert.deepEqual(read({ ...source, ...fixture(issues, prs).source }), unavailable);
		}
	}
});

test("at most 256 review rows before deduplication, without reading any row over the limit", () => {
	const source = example();
	const [first] = source.reviews.rows;
	assert.ok(first);
	const rows = [...source.reviews.rows, ...Array.from({ length: 254 }, () => first)];
	const snapshot = { ...source, reviews: { ...source.reviews, rows } };
	assert.deepEqual(read(snapshot), advice(held, overlap, repeated));
	rows.push(first);
	let touched = false;
	Object.defineProperty(rows, 0, {
		get() {
			touched = true;
			return first;
		},
	});
	assert.deepEqual(read(snapshot), unavailable);
	assert.equal(touched, false);
});

test("replaced, revoked, stale, future or changing evidence withholds the whole report", () => {
	const source = example();
	assert.deepEqual(read(undefined), unavailable);
	assert.deepEqual(read(source, now + 60_001), unavailable);
	assert.deepEqual(read(source, now - 1), unavailable);
	assert.deepEqual(
		coordinatorAdvice(
			() => {
				throw Error("private");
			},
			() => now,
		),
		unavailable,
	);
	for (const after of [undefined, example(), { ...source, base: other }]) {
		let reads = 0;
		assert.deepEqual(
			coordinatorAdvice(
				() => (++reads === 1 ? source : after),
				() => now,
			),
			unavailable,
		);
	}
	let reads = 0;
	assert.deepEqual(
		coordinatorAdvice(
			() => {
				if (++reads === 2) {
					source.reviews.rows.pop();
				}
				return source;
			},
			() => now,
		),
		unavailable,
	);
});

test("a late comment, updated PR, changed clone, or expired observation invalidates a reused snapshot", () => {
	for (const change of [
		(source: AdvisorySource) => Object.assign(source.work.poll.issues[0] ?? {}, { change: "new comment" }),
		(source: AdvisorySource) => Object.assign(source.work.poll.pullRequests[0] ?? {}, { change: "new review" }),
		(source: AdvisorySource) => Object.assign(source.work.poll, { forRun: () => undefined }),
		(source: AdvisorySource) => Object.assign(source.work.poll.pullRequests[0] ?? {}, { reviewCount: 3 }),
		(source: AdvisorySource) => Object.assign(source.checkout, { remoteHeads: new Map() }),
	]) {
		const source = example();
		let reads = 0;
		const current = () => {
			if (++reads === 2) {
				change(source);
			}
			return source;
		};
		assert.deepEqual(
			coordinatorAdvice(current, () => now),
			unavailable,
		);
	}
	for (const end of [now + 60_001, now - 1]) {
		const source = example();
		let calls = 0;
		assert.deepEqual(
			coordinatorAdvice(
				() => source,
				() => (++calls === 1 ? now : end),
			),
			unavailable,
		);
	}
});

test("an incomplete or ambiguous project is not a quiet project and cannot leak a partial question", () => {
	const source = example([]);
	const snapshot = (prs: readonly unknown[]) => ({ ...source, ...fixture(issues, prs).source });
	for (const wrong of [
		{ ...source, repositoryId: 11 },
		{ ...source, host: { ...source.host, repository: "other/demo" } },
		{ ...source, base: other },
		{ ...source, work: { ...source.work, headContradicted: () => true } },
		{ ...source, dependencies: undefined },
		{ ...source, dependencies: { repositoryId: 76543, observedAt: now, complete: true, edges: [[1, 7, 2]] } },
		{ ...source, files: undefined },
		{ ...source, files: new Map([...files].slice(0, 1)) },
		{ ...source, files: new Map(files).set(3, { repositoryId: 76543, complete: true, base, head: HEAD, paths: [] }) },
		{ ...source, files: new Map(files).set(3, { repositoryId: 76543, complete: false, base, head: other, paths: [] }) },
		example([], [issue(7), { ...decision, labels: { nodes: Array(100).fill({ name: "label" }) } }, branch]),
		example([], [issue(7), { ...decision, updatedAt: new Date(now + 1).toISOString() }, branch]),
		example([], [...issues, decision]),
		example([], [issue(7), branch]),
		snapshot([...pulls, pullRequest(24, { headRefName: "run/3" })]),
		snapshot([pulls[0], pullRequest(23, { headRefName: "run/3" })]),
		snapshot([pulls[0], pullRequest(23, { headRefName: "run/3", headRepository: null })]),
	]) {
		assert.deepEqual(read(wrong), unavailable);
	}
});

test("a different PR, head, reviewer identity, snapshot or conflicting review history cannot supply a wake", () => {
	const source = example();
	assert.deepEqual(read({ ...source, reviews: undefined }), unavailable);
	assert.deepEqual(read({ ...source, reviewerLogin: undefined }), unavailable);
	assert.deepEqual(read({ ...source, reviewerLogin: " " }), unavailable);
	assert.deepEqual(read({ ...source, reviewerLogin: source.host.markAuthor }), unavailable);
	for (const change of [
		{ repositoryId: 9 },
		{ observedAt: now - 1 },
		{ pullRequest: 23 },
		{ head: other },
		{ complete: false },
	]) {
		assert.deepEqual(read({ ...source, reviews: { ...source.reviews, ...change } }), unavailable);
	}
	const [first, last] = verdicts;
	assert.ok(first && last);
	for (const change of [
		{ ...last, id: first.id },
		{ ...last, id: 99, state: APPROVED },
		{ ...last, state: "DISMISSED" },
		{ ...last, user: { login: reviewerLogin, type: "User" } },
		{ ...last, submitted_at: "2026-12-11T09:05:00Z" },
	]) {
		const rows = [...verdicts, change];
		assert.deepEqual(read(example(rows)), unavailable);
		assert.deepEqual(read(example(rows.toReversed())), unavailable);
	}
});
