#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openNotes } from "../extension/notes.ts";
import { openRunRecord } from "../extension/record.ts";

const record = process.env.LIMEN_RUN_DIR ?? "";
const CHECKOUT_BELOW_THE_FOLDER_OF_THE_ENGINE = "code";
const BEHAVIOR_NAMED_IN_THE_ISSUE = /^Fake engine: (\S+)$/m;
const GIT_CONFIG_IN_THE_RUN_FOLDER = "fake-engine.gitconfig";
const IDENTITY_WHEN_THE_CLONE_HAS_NONE = "[user]\n\tname = Fake Engine\n\temail = fake-engine@example.com\n";
const roleOfTheRun = process.env.LIMEN_ROLE === "maintainer" ? "maintainer" : "builder";
const LONGER_THAN_ANY_TEST_MS = 120_000;
const SQUASH_THEN_WAIT_TO_FINISH = "squash-then-wait-to-finish";
const BEHAVIORS_THAT_SQUASH = ["squash-when-the-test-says-go-on", SQUASH_THEN_WAIT_TO_FINISH];
const BEHAVIORS_THAT_WAIT_FOR_THE_TEST = ["wait-for-the-test", ...BEHAVIORS_THAT_SQUASH];
const GO_ON = "go-on";
const LATE_COMMIT_DONE = "late-commit-done";
const ENDS_AFTER_ITS_HANDOFF_MS = 2500;
const CHILD_PROCESS_FILE = "child.pid";
const IGNORES_SIGTERM_NOW = "ignores-sigterm-now";
const GOT_SIGTERM = "got-sigterm";
const FINISH_AFTER_A_NOTE = "finish-after-a-note";
const ASK_THE_OWNER_AFTER_A_NOTE = "ask-the-owner-after-a-note";
const WAIT_AFTER_A_NOTE = "wait-after-a-note";
const BEHAVIORS_THAT_GET_A_NOTE = [FINISH_AFTER_A_NOTE, ASK_THE_OWNER_AFTER_A_NOTE, WAIT_AFTER_A_NOTE];
const GOT_A_NOTE = "got-a-note";
const FINISH_READY_FAST = "finish-ready-fast";
const CONTINUE = "continue";
const CONTINUE_THEN_DIE_ONCE = "continue-then-die-once";
const CONTINUE_AFTER_A_NOTE = "continue-after-a-note";
const BEHAVIORS_THAT_CONTINUE_ONCE = [CONTINUE, CONTINUE_THEN_DIE_ONCE, CONTINUE_AFTER_A_NOTE];
const CONTINUE_IN_EACH_RUN = "continue-in-each-run";
const NEEDS_ISSUES_ONCE = /^needs-(\d+(?:-\d+)*)$/;
const FILE_OF_THE_FIRST_STEP = "step-1.txt";
const FILE_OF_THE_RUN_THAT_DIES = "step-2.txt";
const SUMMARY_OF_A_CONTINUE = "Step 1 of 2 is committed: step-1.txt.\n\nNext: add hello.txt.";
const BEHAVIORS_THAT_END_BEFORE_A_TOOL = ["die-with-an-error", "end-with-no-error-before-a-tool"];
const STATUS_AFTER_ONE_TOOL = { state: "working", detail: "bash", tools: 1 };
const FAKE_TOKEN_IN_AN_ERROR = ["ghp", "0123456789abcdefghijABCDEFGHIJ012345"].join("_");
const REVIEWER_NAMED_IN_THE_ISSUE = /^Fake reviewer: (\S+)(?: (\d+))?$/m;
const ANSWER_IN_THE_TASK = /^## Answer of \S+ at /m;
const REVIEWER_COMMITS = /^Fake reviewer commits$/m;
const REVIEWER_WAITS_FOR_THE_TEST = /^Fake reviewer waits$/m;
const EARLIER_REQUEST_FOR_CHANGES = /^### \S+ asked for changes on commit /gm;
const SANDBOX_SETTINGS_OF_THE_RUN = join(record, "sandbox.json");
const VARIABLE_OF_THE_SANDBOX_BEFORE_ITS_SETTINGS_FILE = /^LIMEN_SANDBOX(_|$)/;
const OUTAGE_FILE = process.env.LIMEN_FAKE_OUTAGE ?? "";
const theProviderIsDown = OUTAGE_FILE !== "" && existsSync(OUTAGE_FILE);
const EXPIRED_LOGIN =
	'401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}';
const LIMIT_THAT_A_RETRY_PASSED =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"Claude AI usage limit reached"}}';

if (!record || !existsSync(record)) {
	process.stderr.write("The fake engine starts only with LIMEN_RUN_DIR set to an existing folder.\n");
	process.exit(2);
}

const task = existsSync(join(record, "task.md")) ? readFileSync(join(record, "task.md"), "utf8") : "";
const behavior = BEHAVIOR_NAMED_IN_THE_ISSUE.exec(task)?.[1] ?? process.env.LIMEN_FAKE_ENGINE ?? "commit-and-finish";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (event: object) => process.stdout.write(`${JSON.stringify(event)}\n`);

function writeWhole(name: string, content: string) {
	writeFileSync(join(record, `.${name}.tmp`), content);
	renameSync(join(record, `.${name}.tmp`), join(record, name));
}

async function untilTheTestSaysGoOn(signal = GO_ON): Promise<void> {
	for (const end = Date.now() + LONGER_THAN_ANY_TEST_MS; !existsSync(join(record, signal)); await wait(20)) {
		if (Date.now() > end) {
			process.exit(4);
		}
	}
}

function gitWithTheIdentityOfTheEngineBelowThatOfTheClone(): NodeJS.ProcessEnv {
	const globalConfig = join(dirname(record), GIT_CONFIG_IN_THE_RUN_FOLDER);
	writeFileSync(globalConfig, IDENTITY_WHEN_THE_CLONE_HAS_NONE);
	return { ...process.env, GIT_CONFIG_GLOBAL: globalConfig };
}

function commit(file: string) {
	const env = gitWithTheIdentityOfTheEngineBelowThatOfTheClone();
	const before = existsSync(file) ? readFileSync(file, "utf8") : "";
	writeFileSync(file, `${before}${file} from the fake engine.\n`);
	execFileSync("git", ["add", file], { env });
	execFileSync("git", ["commit", "-q", "-m", `Add ${file}`], { env });
}

async function notesAsTheExtensionGivesThem(): Promise<string> {
	const notes = openNotes(openRunRecord(record), () => true);
	for (const end = Date.now() + LONGER_THAN_ANY_TEST_MS; Date.now() < end; await wait(20)) {
		const result = notes.attachTo({ content: [] });
		if (result) {
			notes.theModelAnswers();
			writeFileSync(join(record, GOT_A_NOTE), "");
			return (result.content ?? []).map((part) => part.text ?? "").join("\n\n");
		}
	}
	return process.exit(4);
}

function finish(notes: string) {
	const outcome = behavior === FINISH_READY_FAST ? "ready-fast" : "ready";
	writeWhole("status.json", `${JSON.stringify({ state: "done", detail: outcome, role: roleOfTheRun })}\n`);
	const handoff = {
		role: roleOfTheRun,
		outcome,
		summary: `Added hello.txt. The issue asked for it.\n\n- \`git log\` shows the commit.${notes && `\n\n${notes}`}`,
	};
	writeWhole("result.json", `${JSON.stringify(handoff, null, 2)}\n`);
}

function commitAStepAndContinue() {
	commit(FILE_OF_THE_FIRST_STEP);
	writeWhole("status.json", `${JSON.stringify({ state: "done", detail: CONTINUE, role: roleOfTheRun })}\n`);
	const footer = /^Fake memory: checkpoint$/m.test(task)
		? [
				"",
				"",
				"```limen-memory-v1",
				JSON.stringify({
					objective: "Finish hello.txt.",
					decisions: [],
					confirmed_facts: ["First step saved."],
					failed_approaches: [],
					remaining_work: ["Check the second step."],
					unresolved_findings: [],
					verification_evidence: ["Read the step file."],
					related_issues: [],
					environment_requirements: [],
				}),
				"```",
			].join("\n")
		: "";
	const handoff = { role: roleOfTheRun, outcome: CONTINUE, summary: SUMMARY_OF_A_CONTINUE + footer };
	writeWhole("result.json", `${JSON.stringify(handoff, null, 2)}\n`);
}

function review() {
	const [, plan = "approve", times = "0"] = REVIEWER_NAMED_IN_THE_ISSUE.exec(task) ?? [];
	if (plan === "die") {
		process.exit(3);
	}
	if (REVIEWER_COMMITS.test(task)) {
		commit("review-note.txt");
	}
	const earlier = (task.match(EARLIER_REQUEST_FOR_CHANGES) ?? []).length;
	const verdict = plan === "request-changes" && earlier < Number(times) ? "request-changes" : "approve";
	const blocking = `One line is missing.\n\n- hello.txt:1: round ${earlier + 1} asks for one more line.`;
	const summary = verdict === "approve" ? "No defect blocks." : blocking;
	const review = { role: "reviewer", outcome: "ready", verdict, summary };
	writeWhole("result.json", `${JSON.stringify(review, null, 2)}\n`);
}

writeFileSync(
	join(record, "engine-call.json"),
	JSON.stringify({
		argv: process.argv.slice(2),
		cwd: process.cwd(),
		role: process.env.LIMEN_ROLE,
		environment: Object.keys(process.env).sort(),
		sandboxSettingsAtTheStart: existsSync(SANDBOX_SETTINGS_OF_THE_RUN)
			? readFileSync(SANDBOX_SETTINGS_OF_THE_RUN, "utf8")
			: "",
		variablesOfTheSandbox: Object.entries(process.env).filter(([name]) =>
			VARIABLE_OF_THE_SANDBOX_BEFORE_ITS_SETTINGS_FILE.test(name),
		),
	}),
);
process.chdir(CHECKOUT_BELOW_THE_FOLDER_OF_THE_ENGINE);
say({ type: "session", behavior });
const endsBeforeATool = theProviderIsDown || BEHAVIORS_THAT_END_BEFORE_A_TOOL.includes(behavior);
const statusAtTheStart = endsBeforeATool ? { state: "working", detail: "", tools: 0 } : STATUS_AFTER_ONE_TOOL;
writeWhole("status.json", `${JSON.stringify({ ...statusAtTheStart, role: roleOfTheRun })}\n`);
if (behavior === "die") {
	process.exit(3);
}
if (theProviderIsDown) {
	const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: EXPIRED_LOGIN };
	say({ type: "message_end", message: failed });
	process.exit(1);
}
if (behavior === "end-with-no-error-before-a-tool") {
	process.exit(0);
}
if (behavior === "die-after-an-error-that-a-retry-passed") {
	say({ type: "auto_retry_start", errorMessage: LIMIT_THAT_A_RETRY_PASSED });
	say({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "The work goes on." }] } });
	process.exit(3);
}
if (behavior === "die-with-an-error") {
	const errorMessage = EXPIRED_LOGIN;
	say({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage } });
	say({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage } });
	say({ type: "agent_end", messages: [{ role: "user", content: "The text of the task is no error." }] });
	process.stderr.write(`Error: the login of the engine ended\n    at refresh (token ${FAKE_TOKEN_IN_AN_ERROR})\n`);
	process.stderr.write(`The key of this machine is ${process.env.FAKE_ENGINE_API_KEY ?? "not set"}.\n`);
	process.exit(1);
}
if (process.env.LIMEN_ROLE === "reviewer") {
	if (REVIEWER_WAITS_FOR_THE_TEST.test(task)) {
		await untilTheTestSaysGoOn();
	}
	review();
	say({ type: "agent_settled" });
	process.exit(0);
}
if (behavior === "sleep") {
	const child = spawn("sleep", [String(LONGER_THAN_ANY_TEST_MS / 1000)], { stdio: "ignore" });
	writeWhole(CHILD_PROCESS_FILE, `${child.pid ?? ""}\n`);
	await wait(LONGER_THAN_ANY_TEST_MS);
}
if (behavior === "commit-then-ignore-sigterm") {
	process.on("SIGTERM", () => writeFileSync(join(record, GOT_SIGTERM), ""));
	commit("early.txt");
	writeFileSync(join(record, IGNORES_SIGTERM_NOW), "");
	await wait(LONGER_THAN_ANY_TEST_MS);
}
const continuesOnceAndDidNotYet =
	BEHAVIORS_THAT_CONTINUE_ONCE.includes(behavior) && !existsSync(FILE_OF_THE_FIRST_STEP);
if (continuesOnceAndDidNotYet || behavior === CONTINUE_IN_EACH_RUN) {
	if (behavior === CONTINUE_AFTER_A_NOTE) {
		await notesAsTheExtensionGivesThem();
	}
	commitAStepAndContinue();
	say({ type: "agent_settled" });
	process.exit(0);
}
if (behavior === CONTINUE_THEN_DIE_ONCE && !existsSync(FILE_OF_THE_RUN_THAT_DIES)) {
	commit(FILE_OF_THE_RUN_THAT_DIES);
	process.exit(3);
}
if (behavior === "nothing-to-do") {
	const handoff = { role: roleOfTheRun, outcome: behavior, summary: "The guides already say it." };
	writeWhole("result.json", `${JSON.stringify(handoff, null, 2)}\n`);
	say({ type: "agent_settled" });
	process.exit(0);
}
const [, needed] = NEEDS_ISSUES_ONCE.exec(behavior) ?? [];
if (needed && !existsSync(FILE_OF_THE_FIRST_STEP)) {
	commit(FILE_OF_THE_FIRST_STEP);
	const prerequisites = needed.split("-").map(Number);
	const handoff = { role: roleOfTheRun, outcome: "blocked", summary: "The parser must land first.", prerequisites };
	writeWhole("result.json", `${JSON.stringify(handoff, null, 2)}\n`);
	say({ type: "agent_settled" });
	process.exit(0);
}
const notes = BEHAVIORS_THAT_GET_A_NOTE.includes(behavior) ? await notesAsTheExtensionGivesThem() : "";
if (behavior === WAIT_AFTER_A_NOTE) {
	await untilTheTestSaysGoOn();
}
const asksTheOwner = behavior === ASK_THE_OWNER_AFTER_A_NOTE || behavior === "ask-the-owner";
if (asksTheOwner && !ANSWER_IN_THE_TASK.test(task)) {
	const summary = "The issue names no color.\n\nWhich color?";
	writeWhole("result.json", `${JSON.stringify({ role: roleOfTheRun, outcome: "blocked", summary }, null, 2)}\n`);
	say({ type: "agent_settled" });
	process.exit(0);
}
if (BEHAVIORS_THAT_WAIT_FOR_THE_TEST.includes(behavior)) {
	commit("early.txt");
	await untilTheTestSaysGoOn();
}
if (BEHAVIORS_THAT_SQUASH.includes(behavior)) {
	execFileSync("git", ["reset", "--quiet", "--soft", "HEAD~1"]);
}
if (behavior !== "keep-hello-if-present" || !existsSync("hello.txt")) {
	commit("hello.txt");
}
if (behavior === SQUASH_THEN_WAIT_TO_FINISH) {
	await untilTheTestSaysGoOn("finish");
}
finish(notes);
say({ type: "agent_settled" });
if (behavior === "finish-then-end-soon") {
	await wait(ENDS_AFTER_ITS_HANDOFF_MS);
}
if (behavior === "finish-then-commit-again") {
	await untilTheTestSaysGoOn();
	commit("late.txt");
	writeFileSync(join(record, LATE_COMMIT_DONE), "");
	await wait(LONGER_THAN_ANY_TEST_MS);
}
