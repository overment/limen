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
	assert.deepEqual(TOOLS_OF_A_RUN_IN_THE_SANDBOX, ["read", "bash", "job", "edit", "write", "finish", "complain"]);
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

const TOO_LONG = "é".repeat(1025);
const REFUSED_PROPOSAL = /^The proposal cannot be published: it has 2050 UTF-8 bytes and the limit is 2048\. /;
const resultOf = (run: { readonly dir: string }) => JSON.parse(readFileSync(join(run.dir, "result.json"), "utf8"));

test("a proposal that cannot be published is refused once with its reason, and the corrected one is kept", async () => {
	for (const [bad, reason] of [
		[TOO_LONG, REFUSED_PROPOSAL],
		[
			"Do\u202e not trust this.",
			/^The proposal cannot be published: it holds the control or invisible character U\+202E\. /,
		],
		["Half a pair: \ud83d", /U\+D83D\. /],
		[{ area: "Escape \u001b[2J" }, /U\+001B\. /],
	] as const) {
		const run = runOnRealFilesAndGit();
		await run.reflect(BUILDER_HANDOFF);
		const [refused, duplicate] = await Promise.all([
			run.callTool("finish", { ...BUILDER_HANDOFF, proposal: bad }),
			run.callTool("finish", { ...BUILDER_HANDOFF, proposal: bad }),
		]);
		assert.match(refused.content[0]?.text ?? "", reason);
		assert.match(refused.content[0]?.text ?? "", /call finish again with the handoff and a corrected proposal/);
		assert.match(duplicate.content[0]?.text ?? "", /next answer/);
		assert.deepEqual([refused.terminate, duplicate.terminate, run.session.shutdowns], [undefined, undefined, 0]);
		assert.equal(existsSync(join(run.dir, "result.json")), false);
		run.theModelAnswers();
		assert.equal(await run.call("finish", { ...BUILDER_HANDOFF, proposal: "A shorter lesson." }), "done");
		assert.deepEqual(resultOf(run), {
			role: "builder",
			...BUILDER_HANDOFF,
			proposal: { freeText: "A shorter lesson." },
		});
	}
});

test("a second proposal that cannot be published is left out in the open, and the handoff goes through", async () => {
	const run = runOnRealFilesAndGit();
	const handoff = { ...BUILDER_HANDOFF, proposal: TOO_LONG };
	await run.reflect(BUILDER_HANDOFF);
	assert.match(await run.call("finish", handoff), REFUSED_PROPOSAL);
	run.theModelAnswers();
	const accepted = await run.callTool("finish", handoff);
	assert.equal(accepted.terminate, true);
	assert.match(accepted.content[0]?.text ?? "", /^done; left out the knowledge proposal: it has 2050 UTF-8 bytes/);
	assert.match(run.log(), /finish ready; left out the knowledge proposal: it has 2050 UTF-8 bytes/);
	assert.deepEqual(resultOf(run), { role: "builder", ...BUILDER_HANDOFF });
	assert.equal(run.session.shutdowns, 1);
});

test("a model that stops or fails after the refusal of its proposal still delivers its handoff", async () => {
	for (const outcome of ["completed", "error"]) {
		const run = runOnRealFilesAndGit();
		await run.reflect(BUILDER_HANDOFF);
		assert.match(await run.call("finish", { ...BUILDER_HANDOFF, proposal: TOO_LONG }), REFUSED_PROPOSAL);
		assert.equal(run.session.on.agent_before_settle?.({ outcome }), undefined);
		assert.deepEqual(resultOf(run), { role: "builder", ...BUILDER_HANDOFF });
		assert.deepEqual([run.status().state, run.session.shutdowns], ["done", 1]);
	}
	const stopped = runOnRealFilesAndGit();
	await stopped.reflect(BUILDER_HANDOFF);
	await stopped.call("finish", { ...BUILDER_HANDOFF, proposal: TOO_LONG });
	assert.equal(stopped.session.on.agent_before_settle?.({ outcome: "aborted" }), undefined);
	assert.equal(existsSync(join(stopped.dir, "result.json")), false, "a stop is no handoff");
	writeFileSync(join(stopped.code, "late.txt"), "late\n");
	assert.deepEqual(stopped.session.on.agent_before_settle?.({ outcome: "completed" }), {
		entries: [ASK_FOR_FINISH],
		continue: true,
	});
	assert.equal(existsSync(join(stopped.dir, "result.json")), false, "a late file is not left behind in silence");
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

test("a blocked builder can name the issues that must land first, once each, and its work must be committed because the next run goes on from it", async () => {
	const run = runOnRealFilesAndGit();
	const handoff = { outcome: "blocked", summary: "The parser must land first.", prerequisites: [12, 12, 15] };
	writeFileSync(join(run.code, "new.txt"), "new\n");
	assert.match(await run.call("finish", handoff), /\?\? new\.txt/);
	rmSync(join(run.code, "new.txt"));
	await run.reflect(handoff);
	assert.equal(await run.call("finish", handoff), "done");
	assert.deepEqual(resultOf(run), { role: "builder", ...handoff, prerequisites: [12, 15] });
});

test("finish refuses prerequisites that no run could wait for, and says how to correct them; an empty list names none", async () => {
	const run = runOnRealFilesAndGit();
	const blocked = { outcome: "blocked", summary: "The parser must land first." };
	for (const prerequisites of ["#12", ["12"], [0], [1.5], [1, 2, 3, 4, 5, 6, 7, 8, 9]]) {
		assert.match(
			await run.call("finish", { ...blocked, prerequisites }),
			/^finish did not end the run\. The prerequisites are not a list of 1 to 8 issue numbers of this repository, as \[12, 15\]\.$/,
		);
	}
	assert.match(
		await run.call("finish", { ...BUILDER_HANDOFF, prerequisites: [12] }),
		/The outcome ready takes no prerequisites\. Leave them out, or finish with the outcome blocked\.$/,
	);
	assert.match(run.log(), /finish refused: its prerequisites cannot be used/);
	assert.equal(existsSync(join(run.dir, "result.json")), false);
	await run.reflect({ ...BUILDER_HANDOFF, prerequisites: [] });
	assert.equal(await run.call("finish", { ...BUILDER_HANDOFF, prerequisites: [] }), "done");
	assert.deepEqual(resultOf(run), { role: "builder", ...BUILDER_HANDOFF });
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
		"message_update",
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
