import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MOST_UNCOMMITTED_FILES_LISTED, REFUSED_FINISH } from "../extension/ending.ts";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { finishParameters } from "../extension/roles.ts";
import { TOOLS_OF_A_RUN_IN_THE_SANDBOX } from "../extension/sandbox.ts";
import { IDENTITY } from "./repository-templates.ts";
import { runOnRealFilesAndGit } from "./session.ts";

const BUILDER_HANDOFF = { outcome: "ready", summary: "Added the file.\n\n- `npm test` → pass" };
const ASK_FOR_FINISH = {
	type: "custom_message",
	customType: "limen",
	content:
		"You ended your turn without calling finish. Keep working if the task is not done; call finish only when the work is done or you are blocked.",
	display: false,
};
const git = (cwd: string, ...argv: string[]) => execFileSync("git", argv, { cwd, env: withoutLocalGitVariables() });

test("only the next answer after one clean reflection can end the run, without a proposal", async () => {
	const run = runOnRealFilesAndGit();
	assert.deepEqual([...run.session.tools.keys()], ["finish", "complain"]);
	assert.deepEqual(TOOLS_OF_A_RUN_IN_THE_SANDBOX, ["read", "bash", "edit", "write", "finish", "complain"]);
	const [first, duplicate] = await Promise.all([
		run.callTool("finish", BUILDER_HANDOFF),
		run.callTool("finish", BUILDER_HANDOFF),
	]);
	assert.equal(first.terminate, undefined);
	assert.equal(
		first.content[0]?.text,
		readFileSync(new URL("../prompts/reflection.md", import.meta.url), "utf8").trim(),
	);
	assert.equal(duplicate.terminate, undefined);
	assert.match(duplicate.content[0]?.text ?? "", /next answer/);
	assert.equal(run.session.shutdowns, 0);
	assert.equal(existsSync(join(run.dir, "result.json")), false);
	run.session.on.message_start?.({ message: { role: "toolResult" } });
	assert.match(await run.call("finish", BUILDER_HANDOFF), /next answer/);
	run.theModelAnswers();
	assert.equal(await run.call("finish", BUILDER_HANDOFF), "done");
	assert.equal(run.status().tools, 4);
	assert.deepEqual(JSON.parse(readFileSync(join(run.dir, "result.json"), "utf8")), {
		role: "builder",
		...BUILDER_HANDOFF,
	});
	assert.equal(run.session.shutdowns, 1);
	assert.deepEqual([run.status().state, run.status().detail], ["done", "ready"]);
	assert.deepEqual(
		readdirSync(run.dir).filter((name) => name.endsWith(".tmp")),
		[],
		"no unfinished file is left beside the result",
	);
});

test("two finishes in one answer record only the first verdict and end the run once", async () => {
	const run = runOnRealFilesAndGit({ role: "reviewer" });
	const first = { outcome: "ready", verdict: "request-changes", summary: "save.ts:7 discards the draft on timeout." };
	await run.reflect(first);
	const [accepted, duplicate] = await Promise.all([
		run.callTool("finish", first),
		run.callTool("finish", { ...first, verdict: "approve", summary: "Changed my mind." }),
	]);
	assert.equal(accepted.terminate, true);
	assert.equal(duplicate.content[0]?.text, "This run has finished. Its first handoff stands.");
	assert.equal(run.session.shutdowns, 1);
	assert.deepEqual(JSON.parse(readFileSync(join(run.dir, "result.json"), "utf8")), { role: "reviewer", ...first });
	assert.equal(run.status().detail, first.verdict);
});

test("dirty retries before and after the reminder never count as a handoff or repeat the reminder", async () => {
	const run = runOnRealFilesAndGit();
	writeFileSync(join(run.code, "README.md"), "Keep both drafts.\n");
	assert.match(await run.call("finish", BUILDER_HANDOFF), /README.md/);
	assert.equal(existsSync(join(run.dir, "result.json")), false);
	git(run.code, ...IDENTITY, "add", "README.md");
	git(run.code, ...IDENTITY, "commit", "-qm", "Explain why both drafts survive");
	await run.reflect(BUILDER_HANDOFF);
	writeFileSync(join(run.code, "scratch"), "late");
	assert.match(await run.call("finish", BUILDER_HANDOFF), /scratch/);
	assert.equal(existsSync(join(run.dir, "result.json")), false);
	rmSync(join(run.code, "scratch"));
	const final = {
		outcome: "ready",
		summary: "Keep both drafts: a timeout does not prove a save failed. See README.md.",
	};
	assert.equal(await run.call("finish", final), "done");
	assert.equal(run.status().tools, 4);
	assert.deepEqual(JSON.parse(readFileSync(join(run.dir, "result.json"), "utf8")), { role: "builder", ...final });
});

test("only the knowledge proposal is optional for either role", () => {
	const builder = finishParameters("builder");
	assert.deepEqual(builder.properties.outcome.enum, ["ready", "ready-fast", "continue", "blocked", "nothing-to-do"]);
	assert.equal(builder.properties.summary.type, "string");
	assert.match(builder.properties.summary.description, /engineering handoff/);
	assert.deepEqual(builder.required, ["outcome", "summary"]);
	const reviewer = finishParameters("reviewer");
	assert.ok(builder.properties.proposal);
	assert.deepEqual(builder.properties.proposal, reviewer.properties.proposal);
	assert.deepEqual(reviewer.properties.outcome, { enum: ["ready"] });
	assert.deepEqual(reviewer.properties.verdict, { enum: ["approve", "request-changes"] });
	assert.equal(reviewer.properties.summary.type, "string");
	assert.match(reviewer.properties.summary.description, /review verdict and evidence/);
	assert.deepEqual(reviewer.required, ["outcome", "verdict", "summary"]);
});

test("finish describes publication without prescribing a summary order", () => {
	for (const role of ["builder", "reviewer"] as const) {
		const { description } = finishParameters(role).properties.summary;
		assert.match(description, /Plain Markdown/);
		assert.match(description, /publishes this verbatim/);
		assert.doesNotMatch(description, /\b(?:First|Then)\b/);
	}
});

test("a builder that reports ready, ready-fast or continue with a file that is not committed is refused, with the files; after the commit finish ends the run", async () => {
	const run = runOnRealFilesAndGit();
	writeFileSync(join(run.code, "new.txt"), "new\n");
	writeFileSync(join(run.code, "README.md"), "changed\n");
	git(run.code, "add", "README.md");
	const refused = await run.callTool("finish", BUILDER_HANDOFF);
	const text = refused.content.map((part) => part.text).join("\n");
	assert.equal(refused.terminate, undefined);
	assert.deepEqual(text.split("\n").slice(0, 3), [REFUSED_FINISH, "A  README.md", "?? new.txt"]);
	assert.match(text, /Commit what belongs to the task and delete the rest, then call finish again\./);
	assert.match(text, /If you cannot, call finish with the outcome blocked\.$/);
	assert.equal(existsSync(join(run.dir, "result.json")), false);
	assert.deepEqual([run.session.shutdowns, run.status().state], [0, "working"]);
	assert.match(run.log(), /finish refused: the checkout has files that are not committed/);
	const refusedAsFast = await run.callTool("finish", { ...BUILDER_HANDOFF, outcome: "ready-fast" });
	assert.equal(refusedAsFast.content[0]?.text.split("\n")[0], REFUSED_FINISH);
	assert.equal(existsSync(join(run.dir, "result.json")), false);
	const refusedAsContinue = await run.callTool("finish", { ...BUILDER_HANDOFF, outcome: "continue" });
	assert.equal(refusedAsContinue.content.map((part) => part.text).join("\n"), text);
	assert.equal(refusedAsContinue.terminate, undefined);
	assert.equal(existsSync(join(run.dir, "result.json")), false);

	rmSync(join(run.code, "new.txt"));
	git(run.code, ...IDENTITY, "commit", "-q", "-m", "Change the README");
	await run.reflect(BUILDER_HANDOFF);
	assert.equal(await run.call("finish", BUILDER_HANDOFF), "done");
	assert.equal(run.session.shutdowns, 1);
});

test("a builder whose files are all committed ends the run with continue: the handoff is the result of the record, and the status reads done", async () => {
	const run = runOnRealFilesAndGit();
	const handoff = { outcome: "continue", summary: "Step 1 of 3 is committed.\n\nNext: step 2." };
	await run.reflect(handoff);
	assert.equal(await run.call("finish", handoff), "done");
	assert.deepEqual(JSON.parse(readFileSync(join(run.dir, "result.json"), "utf8")), { role: "builder", ...handoff });
	assert.deepEqual([run.session.shutdowns, run.status().state, run.status().detail], [1, "done", "continue"]);
});

test("the refusal lists at most 40 files and counts the rest", async () => {
	const run = runOnRealFilesAndGit();
	for (let file = 0; file < MOST_UNCOMMITTED_FILES_LISTED + 2; file++) {
		writeFileSync(join(run.code, `file-${file}.txt`), "new\n");
	}
	const lines = (await run.call("finish", BUILDER_HANDOFF)).split("\n");
	assert.equal(lines.length, MOST_UNCOMMITTED_FILES_LISTED + 3);
	assert.equal(lines.at(-2), "and 2 more");
});

test("finish refuses nothing else: a blocked builder, a builder with nothing to do and a reviewer end with files that are not committed, and with an empty summary", async () => {
	for (const outcome of ["blocked", "nothing-to-do"]) {
		const run = runOnRealFilesAndGit();
		writeFileSync(join(run.code, "new.txt"), "new\n");
		await run.reflect({ outcome, summary: "" });
		assert.equal(await run.call("finish", { outcome, summary: "" }), "done", outcome);
		assert.deepEqual([run.status().state, run.status().detail], ["blocked", outcome]);
	}
	const review = runOnRealFilesAndGit({ role: "reviewer" });
	writeFileSync(join(review.code, "new.txt"), "new\n");
	const handoff = { outcome: "ready", verdict: "request-changes", summary: "`a.ts:1` is wrong." };
	await review.reflect(handoff);
	assert.equal(await review.call("finish", handoff), "done");
	assert.deepEqual([review.status().state, review.status().detail], ["done", "request-changes"]);
	assert.deepEqual(JSON.parse(readFileSync(join(review.dir, "result.json"), "utf8")), { role: "reviewer", ...handoff });
});

test("a ready builder whose checkout Git cannot read is refused with the reason, because a failed read is no pass", async () => {
	const run = runOnRealFilesAndGit();
	rmSync(join(run.code, ".git"), { recursive: true });
	const refused = await run.call("finish", BUILDER_HANDOFF);
	assert.match(refused.split("\n")[1] ?? "", /^Git could not list the files \(.*not a git repository.*\)\.$/);
	assert.equal(existsSync(join(run.dir, "result.json")), false);
	await run.reflect({ outcome: "blocked", summary: "Git is broken." });
	assert.equal(await run.call("finish", { outcome: "blocked", summary: "Git is broken." }), "done");
});

test("after finish, a second finish changes nothing: the first handoff stands", async () => {
	const run = runOnRealFilesAndGit();
	await run.reflect(BUILDER_HANDOFF);
	await run.call("finish", BUILDER_HANDOFF);
	const second = await run.call("finish", { outcome: "blocked", summary: "changed my mind" });
	assert.equal(second, "This run has finished. Its first handoff stands.");
	assert.equal(JSON.parse(readFileSync(join(run.dir, "result.json"), "utf8")).summary, BUILDER_HANDOFF.summary);
	assert.equal(run.session.shutdowns, 1);
	assert.equal(run.status().state, "done");
});

test("an abort or timeout during reflection leaves no result for publication and asks for nothing", async () => {
	for (const reason of ["AbortError", "TimeoutError"]) {
		const run = runOnRealFilesAndGit();
		await run.reflect(BUILDER_HANDOFF);
		const signal = AbortSignal.abort(new DOMException(reason, reason));
		const cancelled = await run.callTool("finish", BUILDER_HANDOFF, signal);
		assert.equal(cancelled.terminate, undefined);
		assert.equal(run.session.on.agent_before_settle?.({ outcome: "aborted" }), undefined);
		run.quit();
		assert.equal(run.session.shutdowns, 0);
		assert.equal(existsSync(join(run.dir, "result.json")), false);
	}
});

test("replaying a finished record cannot replace the original handoff or start another reflection", async () => {
	const run = runOnRealFilesAndGit();
	await run.reflect(BUILDER_HANDOFF);
	await run.call("finish", BUILDER_HANDOFF);
	const replay = runOnRealFilesAndGit({ recordDir: run.dir });
	assert.match(await replay.call("finish", { outcome: "blocked", summary: "different" }), /first handoff stands/);
	assert.equal(replay.status().detail, "ready");
	assert.equal(JSON.parse(readFileSync(join(run.dir, "result.json"), "utf8")).summary, BUILDER_HANDOFF.summary);
});

test("a detached run that ends its turn without finish is asked once; an attended run and a failed turn are never asked", async () => {
	const detached = runOnRealFilesAndGit();
	const first = detached.session.on.agent_before_settle?.({ outcome: "completed", entries: [{ kept: true }] });
	assert.deepEqual(first, { entries: [{ kept: true }, ASK_FOR_FINISH], continue: true });
	assert.equal(detached.session.on.agent_before_settle?.({ outcome: "completed" }), undefined);
	assert.equal(detached.log().match(/asked for finish/g)?.length, 1);
	assert.equal(existsSync(join(detached.dir, "result.json")), false);

	const failedTurn = runOnRealFilesAndGit();
	assert.equal(failedTurn.session.on.agent_before_settle?.({ outcome: "error" }), undefined);

	const attended = runOnRealFilesAndGit({ attended: true });
	assert.equal(attended.session.on.agent_before_settle?.({ outcome: "completed" }), undefined);
});

test("a run that was asked for finish, and then finishes, ends as any run", async () => {
	const run = runOnRealFilesAndGit();
	assert.deepEqual(run.session.on.agent_before_settle?.({ outcome: "completed" }), {
		entries: [ASK_FOR_FINISH],
		continue: true,
	});
	await run.reflect(BUILDER_HANDOFF);
	assert.equal(await run.call("finish", BUILDER_HANDOFF), "done");
	assert.equal(run.session.on.agent_before_settle?.({ outcome: "completed" }), undefined);
	assert.deepEqual([run.session.shutdowns, run.status().state, run.status().detail], [1, "done", "ready"]);
});

test("after an accepted finish the extension starts no turn: Pi makes no further request, and no ask for finish", async () => {
	const run = runOnRealFilesAndGit();
	await run.reflect(BUILDER_HANDOFF);
	const accepted = await run.callTool("finish", BUILDER_HANDOFF);
	assert.equal(accepted.terminate, true, "the result of finish ends the batch with no further model request");
	assert.equal(run.session.on.agent_before_settle?.({ outcome: "completed" }), undefined);
});

test("the extension hears these events of Pi and no other, and the record of a run holds no message folder", async () => {
	const run = runOnRealFilesAndGit();
	assert.deepEqual(Object.keys(run.session.on).sort(), [
		"agent_before_settle",
		"agent_settled",
		"agent_start",
		"message_start",
		"session_shutdown",
		"session_start",
		"tool_execution_start",
		"tool_result",
	]);
	assert.equal(run.toolResult("the output of a tool"), undefined, "with no note, a tool result stays as it is");
	await run.reflect(BUILDER_HANDOFF);
	await run.call("finish", BUILDER_HANDOFF);
	assert.deepEqual(readdirSync(run.dir).sort(), ["log", "result.json", "status.json"]);
});
