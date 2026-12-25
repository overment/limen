import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPOSITORY, WRITER } from "./lesson-github.ts";
import { GUIDES, lessonWorld } from "./lesson-world.ts";
import { gitIn } from "./project-repository.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

type World = ReturnType<typeof lessonWorld>;
type Settled = Exclude<ReturnType<World["settle"]>, { kind: "invalid" }>;
type Edit = NonNullable<Settled["task"]>["edits"][number];

const STALE = "Every boarding opens a dialog that the passenger must confirm.";
const PROMISE = "docs/promise.md";
const TIDES = "guides/tides.md";

function settledOf(world: World, judgment: object): Settled {
	const settled = world.settle(judgment);
	assert.ok(settled.kind !== "invalid", JSON.stringify(settled));
	return settled;
}

const proposes = (runs: readonly string[], edits: readonly object[]) => ({
	answers: [{ outcome: "propose-knowledge-task", runs, because: "The next builder would restore the dialog." }],
	change: { decision: "A boarding needs no confirmation.", check: "Board twice. No dialog opens.", edits },
});
const correctsThePromise = {
	result: "correct",
	takes: [{ path: PROMISE, text: STALE }],
	puts: { path: PROMISE, text: "A boarding shows in the list at once, with no dialog." },
	because: "The merged change removed the dialog.",
};

test(
	"both roles report one stale claim: one task names the claim, the merge, the decision and the check, once",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = lessonWorld();
		const task = world.mergeTask(7, { "src/boarding.ts": "export const boarding = 'list';\n" });
		const runs = [
			world.publish({ ...task, proposal: `${PROMISE} still asks for a confirmation. src/boarding.ts has none.` }),
			world.publish({ ...task, role: "reviewer", attempt: 2, proposal: { note: `The dialog of ${PROMISE} is gone` } }),
		];
		assert.deepEqual(world.look().together[0], { by: "task #7", runs });
		const settled = settledOf(world, proposes(runs, [correctsThePromise]));
		assert.equal(settled.kind, "propose-knowledge-task");
		assert.equal(settled.items.length, 1);
		assert.deepEqual(settled.items[0]?.reports, settled.task?.evidence);
		assert.deepEqual(
			settled.task?.evidence.map(({ run, change }) => [run, "commit" in change && change.commit]),
			runs.map((run) => [run, task.merged]),
		);
		assert.deepEqual(settled.task?.onlyTheOwnerMerges, [PROMISE]);
		const [edit] = settled.task?.edits ?? [];
		assert.deepEqual(edit?.takes, [
			{ path: PROMISE, text: STALE, line: 3, history: `${world.look().current}:${PROMISE}` },
		]);
		assert.ok(settled.task && settled.task.bytes.after < settled.task.bytes.before);

		world.addTask({ number: 50, body: `Correct the promise.\r\n\r\n${settled.record}\r\n` });
		const second = world.pass();
		assert.equal(second.kind, "reuse-existing");
		assert.deepEqual(
			second.left.inOpenTasks,
			runs.map((run) => ({ run, task: 50 })),
		);
	},
);

test(
	"three runs of one task say the same in other words: one item with three sources, or the open task that has it",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = lessonWorld();
		const task = world.mergeTask(4, { "src/ramp.ts": "export {};\n" });
		const words = [
			"A ferry that is added as a module gets no support on a sloped ramp by itself.",
			{ gap: "sloped ramps", detail: "a new ferry floats above them until its module asks for support" },
			"Nothing says that a module must switch on the ramp support.",
		];
		const runs = words.map((proposal, index) => world.publish({ ...task, attempt: index + 1, proposal }));
		const add = {
			result: "add",
			takes: [],
			puts: { path: "guides/ramps.md", text: "- A ferry from a module needs `support: true` on a sloped ramp." },
			because: "No guide says it, so the text replaces nothing.",
		};
		const settled = settledOf(world, proposes(runs, [add]));
		assert.deepEqual(
			settled.items.map(({ reports }) => reports.map(({ run }) => run)),
			[runs],
		);
		assert.deepEqual(settled.task?.onlyTheOwnerMerges, []);

		world.addTask({ number: 60, body: "Explain the ramp support." });
		const reuse = { outcome: "reuse-existing", runs, task: 60, because: "Task 60 already explains it." };
		const reused = settledOf(world, { answers: [reuse] });
		assert.equal(reused.kind, "reuse-existing");
		assert.equal("record" in reused, false);
	},
);

test(
	"a fault of the machine belongs elsewhere, a product choice is a question, and a lesson without evidence stays open",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = lessonWorld();
		const task = world.mergeTask(4, { "src/ramp.ts": "export {};\n" });
		const [busy, choice, later] = [
			"The machine was busy and the tests timed out.",
			"Should a held seat expire? AGENTS.md says never, and the crew asks for one hour.",
			"Perhaps the tables are wrong.",
		].map((proposal, index) => world.publish({ ...task, attempt: index + 1, proposal }));
		const question = "May a held seat expire after one hour? A passenger could lose a booked seat.";
		const settled = settledOf(world, {
			answers: [
				{ outcome: "no-work", runs: [busy], because: "No guide causes it.", belongsTo: "the operator of the machine" },
				{ outcome: "owner-decision-required", runs: [choice], because: "It changes the promise.", question },
				{ outcome: "incomplete", runs: [later], because: "The report names no table." },
			],
		});
		assert.equal(settled.kind, "owner-decision-required");
		assert.equal("task" in settled, false);
		assert.deepEqual(
			settled.items.map(({ outcome, belongsTo, question: asked }) => [outcome, belongsTo ?? asked]),
			[
				["no-work", "the operator of the machine"],
				["owner-decision-required", question],
				["incomplete", undefined],
			],
		);
		world.commentOn(90, settled.record ?? "");
		assert.deepEqual(
			world.look().reports.map(({ run }) => run),
			[later],
		);
	},
);

const LONG_TIDES = [
	"# Tides",
	"",
	"- For a tide change run `test/harbor-north.ts`.",
	"- The tables round down, so a late ferry waits.",
	"- A late ferry waits, because the tables round down.",
	"- In 2024 the crew read the tables on paper.",
	"- A captain may refuse a crossing at any tide.",
	"",
].join("\n");

function applied(world: World, edits: readonly Edit[]): Record<string, string> {
	const files = new Map<string, string>();
	const textOf = (path: string) => files.get(path) ?? world.textAt(path) ?? "";
	for (const { takes, puts } of edits) {
		const inPlace = takes.find(({ path }) => puts && !puts.alreadyThere && path === puts.path);
		for (const taken of takes) {
			files.set(
				taken.path,
				textOf(taken.path).replace(taken.text, () => (taken === inPlace ? (puts?.text ?? "") : "")),
			);
		}
		if (puts && !puts.alreadyThere && !inPlace) {
			files.set(puts.path, `${textOf(puts.path)}${puts.text}`);
		}
	}
	return Object.fromEntries(files);
}

test(
	"a shorter guide keeps each decision that still holds, and each text that left has a reason and a readable past",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = lessonWorld({ ...GUIDES, [TIDES]: LONG_TIDES });
		const task = world.mergeTask(9, { "src/tides.ts": "export const tides = 2;\n" });
		const proposal = `${TIDES} names the north tests and leaves out test/harbor-south.ts, which reads the same tables.`;
		const runs = [world.publish({ ...task, proposal })];
		const [, , north = "", rounds = "", again = "", paper = "", captain = ""] = LONG_TIDES.split("\n");
		const both = "- For a tide change run `test/harbor-north.ts` and `test/harbor-south.ts`.";
		const line = (text: string) => ({ path: TIDES, text: `${text}\n` });
		const edits = [
			{ result: "correct", takes: [line(north)], puts: line(both), because: "Both harbors read the tables." },
			{ result: "consolidate", takes: [line(again)], puts: line(rounds), because: "It says the line above twice." },
			{ result: "retire", takes: [line(paper)], because: "It only explains the past." },
			{
				result: "make-visible",
				takes: [line(captain)],
				puts: { path: "AGENTS.md", text: `${captain}\n` },
				because: "Each run must know it without a search.",
			},
		];
		const settled = settledOf(world, proposes(runs, edits));
		assert.ok(settled.task);
		const { bytes, edits: accepted, onlyTheOwnerMerges, readAt } = settled.task;
		assert.deepEqual(onlyTheOwnerMerges, ["AGENTS.md"]);
		assert.deepEqual(
			accepted.map(({ puts }) => puts?.alreadyThere),
			[false, true, undefined, false],
		);

		const paths = ["AGENTS.md", TIDES];
		const sizeOf = () => paths.reduce((sum, path) => sum + Buffer.byteLength(world.textAt(path) ?? ""), 0);
		assert.equal(sizeOf(), bytes.before);
		world.change(applied(world, accepted), "One considered change");
		assert.equal(sizeOf(), bytes.after);
		assert.ok(bytes.after < bytes.before);
		const guides = paths.map((path) => world.textAt(path)).join("\n");
		const taken = accepted.flatMap(({ takes }) => takes);
		for (const decision of [north, rounds, again, paper, captain]) {
			const accounted = taken.find(({ text }) => text === `${decision}\n`);
			assert.ok(guides.includes(decision) || accounted, decision);
			assert.ok(gitIn(world.folder, "show", accounted?.history ?? `${readAt}:${TIDES}`).includes(decision));
		}
		for (const holds of [both, rounds, captain]) {
			assert.equal(guides.split(holds).length, 2, holds);
		}
		assert.ok(!guides.includes(paper) && !guides.includes(again));
	},
);

test(
	"a judgment that the guides or the packet contradict is refused with the reason",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = lessonWorld();
		const task = world.mergeTask(7, { "src/boarding.ts": "export const boarding = 'list';\n" });
		const runs = [1, 2].map((attempt) => world.publish({ ...task, attempt, proposal: `${PROMISE} is stale.` }));
		const [first = ""] = runs;
		const refused = (judgment: object, reason: RegExp) => {
			const settled = world.settle(judgment);
			assert.ok(settled.kind === "invalid", JSON.stringify(settled));
			assert.match(settled.reason, reason);
		};
		const noWork = { outcome: "no-work", runs, because: "Nothing." };
		const edit = (changed: object) => proposes(runs, [{ ...correctsThePromise, ...changed }]);
		refused({ answers: [{ ...noWork, runs: [first] }] }, /Each run of the packet needs one answer/);
		refused({ answers: [noWork, { ...noWork, runs: [first] }] }, /Each run of the packet needs one answer/);
		refused({ answers: [{ ...noWork, outcome: "merge-it" }] }, /An outcome is one of/);
		refused({ answers: [{ ...noWork, because: " " }] }, /"because" needs text/);
		refused({ answers: [{ ...noWork, outcome: "reuse-existing", task: 7 }] }, /#7 is no open knowledge task/);
		refused({ answers: [{ ...noWork, outcome: "owner-decision-required" }] }, /"question"/);
		refused({ ...proposes(runs, [correctsThePromise]), answers: [noWork] }, /and only then/);
		refused({ answers: proposes(runs, []).answers }, /and only then/);
		refused(proposes(runs, []), /1 to 8 edits/);
		refused(edit({ takes: [] }), /takes 1 to 1 passages, and this edit takes 0/);
		refused(edit({ result: "retire" }), /does not say where text goes/);
		refused(edit({ result: "rewrite" }), /The result of an edit is one of/);
		refused(edit({ takes: [{ path: PROMISE, text: "e" }] }), /holds this passage \d+ times, not once/);
		refused(edit({ takes: [{ path: "../secret.md", text: "e" }] }), /no path of a Markdown file/);
		refused(edit({ takes: [{ path: ".github/limen.json", text: "e" }] }), /no path of a Markdown file/);
		refused(
			edit({ puts: { path: "AGENTS.md", text: "A passenger never loses a booked seat." } }),
			/already holds this text/,
		);
		const partOfTheClaim = { ...correctsThePromise, takes: [{ path: PROMISE, text: "opens a dialog" }] };
		refused(proposes(runs, [correctsThePromise, partOfTheClaim]), /Two edits take the same text/);

		const { key } = world.look();
		world.change({ [PROMISE]: "# Promise\n\nA boarding shows in the list.\n" }, "Correct the promise");
		refused({ key, answers: [noWork] }, /for another packet/);
		refused(edit({}), /holds this passage 0 times, not once: "Every boarding opens/);
		assert.equal(settledOf(world, { answers: [noWork] }).kind, "no-work");
	},
);

const PROGRAM_THAT_ANSWERS_AS_GH = `import { readFileSync } from "node:fs";
const answers = JSON.parse(readFileSync(new URL("./answers.json", import.meta.url), "utf8"));
const answer = answers[process.argv.at(-1)];
if (answer === undefined || process.argv.includes("--method")) {
	console.error("no answer for " + process.argv.slice(2).join(" "));
	process.exit(1);
}
console.log(JSON.stringify(answer));
`;

test(
	"the command reads GitHub, fetches the heads of merged branches, prints the packet and settles a judgment",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = lessonWorld();
		const task = world.mergeTask(7, { "src/boarding.ts": "export const boarding = 'list';\n" });
		const run = world.publish({ ...task, proposal: `${PROMISE} is stale.` });
		gitIn(world.folder, "update-ref", "refs/pull/107/head", task.head);
		gitIn(world.folder, "branch", "-qD", "run/7");
		const clone = join(tempFolderOfATest("lesson-clone-"), "clone");
		gitIn(world.folder, "clone", "-q", "--no-local", "--single-branch", "--branch", "main", world.folder, clone);
		const current = world.change({ "src/ramp.ts": "export {};\n" }, "Merge after the clone");

		const bin = tempFolderOfATest("lesson-bin-");
		const repository = `repos/${REPOSITORY}`;
		const paths = [
			`${repository}/issues/comments?per_page=100`,
			`${repository}/issues?labels=knowledge-maintenance&state=all&per_page=100`,
			`${repository}/pulls?state=all&per_page=100&head=octo:run/7`,
		];
		const answers = {
			...Object.fromEntries(paths.map((path) => [path, world.answerOf(path)])),
			[`${repository}/issues/comments?per_page=100&since=2026-12-18T00%3A00%3A00Z`]: [[]],
			[repository]: { default_branch: "main" },
			[`${repository}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { type: "commit", sha: current } },
		};
		writeFileSync(join(bin, "answers.json"), JSON.stringify(answers));
		writeFileSync(join(bin, "answer.mjs"), PROGRAM_THAT_ANSWERS_AS_GH);
		writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, "answer.mjs")}' "$@"\n`);
		chmodSync(join(bin, "gh"), 0o755);
		const command = (args: readonly string[], input = "") =>
			spawnSync(process.execPath, [join(import.meta.dirname, "../bin/lesson-pass.ts"), ...args], {
				input,
				encoding: "utf8",
				env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
			});
		const refs = () => gitIn(clone, "for-each-ref", "--format=%(refname)");
		const before = refs();
		const looked = command([REPOSITORY, WRITER, clone]);
		assert.equal(looked.status, 0, looked.stderr);
		const { kind, packet } = JSON.parse(looked.stdout);
		assert.equal(kind, "look");
		assert.equal(packet.current, current);
		assert.equal(packet.reports[0].change.files.asOnTheBranch, 1);
		assert.deepEqual(packet.reports[0].gaps, []);
		assert.equal(refs(), before);
		const judgment = JSON.stringify({ key: packet.key, ...proposes([run], [correctsThePromise]) });
		const settled = command([REPOSITORY, WRITER, clone, "--judgment"], judgment);
		assert.equal(JSON.parse(settled.stdout).kind, "propose-knowledge-task", settled.stderr);
		const since = command([REPOSITORY, WRITER, clone, "--since", "2026-12-18T00:00:00Z"]);
		assert.equal(JSON.parse(since.stdout).kind, "no-work", since.stderr);
		const wrong = command([REPOSITORY, WRITER]);
		assert.equal(wrong.status, 1);
		assert.match(wrong.stderr, /^Usage: /);
		assert.equal(readFileSync(join(clone, PROMISE), "utf8"), world.textAt(PROMISE));
	},
);
