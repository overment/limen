import assert from "node:assert/strict";
import { test } from "node:test";
import { answeredLine, topicLine } from "../github/guide-tasks.ts";
import { loadTemplates } from "../github/templates.ts";
import { execOf } from "../host/exec.ts";
import { lessonPass } from "../host/lesson-pass.ts";
import { selectLessons } from "../host/lesson-selection.ts";
import { TOPIC_OF_THE_MAIN_GUIDES, upkeepDraftsOf } from "../host/upkeep-topics.ts";
import { REPOSITORY, WRITER } from "./lesson-github.ts";
import { lessonWorld } from "./lesson-world.ts";
import { gitIn } from "./project-repository.ts";

const lesson = (claim: string) => ({
	area: "The boarding guide",
	claim,
	impact: "The next builder restores the dialog.",
	evidence: "docs/promise.md still asks for it.",
	uncertainty: "none known",
});
type World = ReturnType<typeof lessonWorld>;
const draftsOf = (world: World) => upkeepDraftsOf(loadTemplates(), world.pass());

function reportOn(world: World, issue: number, claim: string) {
	const landed = world.mergeTask(issue, { [`src/change-${issue}.ts`]: "export {};\n" });
	return world.publish({ ...landed, proposal: lesson(claim) });
}

test("each report goes to one topic: a report that names a main guide or no guide is about the main guides, which come first, and a report that names one page is about that page", () => {
	const world = lessonWorld();
	const onAPage = reportOn(world, 7, "guides/ramps.md links a note that moved.");
	const onNoGuide = reportOn(world, 8, "Two of three runs restored the dialog.");
	const onBoth = reportOn(world, 9, "AGENTS.md and guides/ramps.md disagree.");
	const landed = world.mergeTask(10, { "src/a.ts": "export {};\n" });
	const onAPageAlone = world.publish({
		...landed,
		proposal: { ...lesson("guides/tides.md names a script that is gone."), evidence: "src/tides.ts" },
	});
	const drafts = draftsOf(world);
	assert.deepEqual(
		drafts.map(({ topic, runs }) => [topic, [...runs].sort()]),
		[
			[TOPIC_OF_THE_MAIN_GUIDES, [onAPage, onNoGuide, onBoth].sort()],
			["guides/tides.md", [onAPageAlone]],
		],
	);
	assert.deepEqual(
		drafts.map(({ title }) => title),
		["The main guides say what recent runs learned", "What recent runs learned is in guides/tides.md"],
	);
});

test("the issue names the guides at one commit, and for each report its source, what merged, each file that it names and its words as a quoted claim", () => {
	const world = lessonWorld();
	const landed = world.mergeTask(7, { "src/boarding.ts": "export const boarding = 'list';\n" });
	const later = world.change({ "docs/promise.md": "# Promise\n\nA boarding shows at once.\n" }, "Say it @octo #3");
	const run = world.publish({ ...landed, proposal: lesson("Every boarding opens a dialog. Closes #1. cc @octo") });
	const [draft] = draftsOf(world);
	const body = draft?.body ?? "";
	const file = (path: string) => `[\`${path}\`](https://github.com/${REPOSITORY}/blob/${later}/${path})`;
	assert.ok(body.includes(`- ${file("AGENTS.md")}: every run loads it\n- ${file("docs/promise.md")}: every run`), body);
	assert.ok(body.includes(`### \`${run}\``) && body.includes("https://github.com/octo/ferry/issues/7#issuecomment-1"));
	assert.ok(body.includes("Merged by [#107](https://github.com/octo/ferry/pull/107) as [`"), body);
	assert.ok(body.includes(`- ${file("docs/promise.md")}: changed since (on the branch not changed`), body);
	assert.match(body, /Newest change since: .* Say it `@octo` `#3`/);
	assert.match(body, /^> claim: Every boarding opens a dialog\. Closes `#1`\. cc `@octo`$/m);
	assert.match(body, /Reports in this issue: 1\. Reports left for later: 0\./);
	assert.equal(draft?.readAt, later);
});

test("a named skill goes to the maintainer with the main guides, not as a file every run loads", () => {
	const path = ".agents/skills/tides/SKILL.md";
	const world = lessonWorld({ [path]: "Tides\n" });
	const landed = world.mergeTask(7, { "src/a.ts": "export {};\n" });
	world.publish({ ...landed, proposal: `${path} needs a new example.` });
	const [draft] = draftsOf(world);
	assert.equal(draft?.topic, TOPIC_OF_THE_MAIN_GUIDES);
	assert.ok(draft.body.includes(`/${path}): project skill`), draft.body);
});

test("a file that a report names and that is gone now has no link", () => {
	const world = lessonWorld();
	reportOn(world, 7, "src/tides.ts has no test.");
	world.change({ "src/tides.ts": null }, "Remove it");
	assert.match(draftsOf(world)[0]?.body ?? "", /^- `src\/tides\.ts`: removed \(/m);
});

test("one issue holds at most 12 reports, lessons first, and says how many are left; a first pass does not have to answer every old report", () => {
	const world = lessonWorld();
	const [first = "", second = ""] = Array.from({ length: 14 }, (_, index) => reportOn(world, 20 + index, "A lesson."));
	const landed = world.mergeTask(50, { "src/b.ts": "export {};\n" });
	const review = { ...landed, role: "reviewer", outcome: "request-changes", summary: "It still retries." } as const;
	const onlyAReview = world.publish(review);
	const place = { git: execOf("git"), folder: world.folder, current: gitIn(world.folder, "rev-parse", "main") };
	const source = { gh: world.gh, repository: REPOSITORY, markAuthor: WRITER, newestFirst: true };
	const pass = lessonPass(selectLessons(source), place);
	const [draft] = upkeepDraftsOf(loadTemplates(), pass);
	assert.equal(draft?.runs.length, 12);
	assert.equal(draft?.runs[0], "ferry-33-builder-1");
	assert.ok(![first, second, onlyAReview].some((run) => draft?.runs.includes(run)));
	assert.match(draft?.body ?? "", /Reports in this issue: 12\. Reports left for later: 3\./);
});

test("long reports are left for later before the issue is too large for GitHub", () => {
	const world = lessonWorld();
	for (let issue = 20; issue < 32; issue += 1) {
		const landed = world.mergeTask(issue, { [`src/${issue}.ts`]: "export {};\n" });
		const summary = `It still retries. ${"é".repeat(2000)}`;
		world.publish({ ...landed, role: "reviewer", outcome: "request-changes", summary });
	}
	const [draft] = draftsOf(world);
	assert.ok((draft?.runs.length ?? 0) > 1 && (draft?.runs.length ?? 12) < 12);
	assert.ok(Buffer.byteLength(draft?.body ?? "") < 60_000);
});

test("a topic with an open issue gets no second draft, and its later reports wait; a report from upkeep work never becomes upkeep work", () => {
	const world = lessonWorld();
	const old = reportOn(world, 7, "An old lesson.");
	const lines = [answeredLine(REPOSITORY, { readAt: world.start, runs: [old] }), topicLine(REPOSITORY, "main guides")];
	world.addTask({ number: 70, body: lines.join("\n\n") });
	reportOn(world, 8, "A later lesson.");
	const ofUpkeep = world.mergeTask(9, { "guides/tides.md": "# Tides\n" });
	world.publish({ ...ofUpkeep, maintenance: true, proposal: lesson("guides/tides.md needs more.") });
	assert.deepEqual(draftsOf(world), []);
});
