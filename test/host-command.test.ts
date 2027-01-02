import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { localChatFileIn } from "../extension/local-chat-grant.ts";
import { localScoutFileIn } from "../extension/local-scout-grant.ts";
import { notesInTheRecord } from "../extension/notes.ts";
import { NOTES_GOT_FILE, PUBLICATION_RECEIPT } from "../extension/record.ts";
import { LOCKS } from "../github/claim.ts";
import type { Exec } from "../host/exec.ts";
import { limenFoldersOf } from "../host/limen-home.ts";
import { processAlive } from "../host/process.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { commandWorld, EMAIL_OF_THE_BUILDER_OF_THE_WORLDS, filesUnder, runOneIssue } from "./command-world.ts";
import {
	BUILDER_OF_THE_WORLDS,
	branchHead,
	type FakeGitHub,
	newPullRequestFields,
	runMarksOf,
	withoutTheMark,
} from "./fake-gh.ts";
import { folderIn, REPOSITORY } from "./host-world.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES, until, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";
import { stopTheLiveEnginesIn } from "./watch-world.ts";

const RUN = "alpha-7-builder-1";
const ORIGIN = (run: string) => `Run ${run} · studio · sandbox-exec · builder · fake/fake-model off`;

const marksOf = (github: FakeGitHub) => runMarksOf(github, 7).map((mark) => [mark.run, mark.state, mark.outcome]);
const bodiesOnIssue = (github: FakeGitHub) =>
	github.comments.filter((comment) => comment.issue === 7).map((c) => c.body);
const recordOf = (runsRoot: string, run = RUN) => folderIn(runsRoot, run).record;
const LONGEST_WAIT_FOR_A_LATE_COMMIT_MS = 3000;

function assertTheEndIsOneCommentUnderTheLock({ github, bare }: { github: FakeGitHub; bare: string }): void {
	const withTheMark = bodiesOnIssue(github).filter((body) => body.includes("<!-- limen-run "));
	assert.equal(withTheMark.length, 1, "one comment on the issue holds the ended mark");
	assert.ok(withTheMark[0]?.endsWith(ORIGIN(RUN)), "it is the comment of the run");
	assert.deepEqual(
		runMarksOf(github, 7).map((mark) => [mark.run, mark.outcome, mark.machine, mark.endedAt !== null]),
		[[RUN, "ready", "studio", true]],
	);
	const askedForAReferenceOrACommit = github.calls.filter((call) =>
		/\/git\/(refs|commits|matching-refs)/.test(call.argv.join(" ")),
	);
	assert.deepEqual(askedForAReferenceOrACommit, [], "no end reference is written or read");
	assert.equal(lockIn(bare, 7), undefined, "the end deleted the lock of the run");
}

function waitWithoutTheEventLoop(done: () => boolean, withinMs: number): void {
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	for (const end = Date.now() + withinMs; !done() && Date.now() < end; ) {
		Atomics.wait(sleeper, 0, 0, 20);
	}
}

test(
	"an issue with a run label ends with a pushed branch, a pull request, the handoff on it, a comment, an ended mark, free labels and a local run that is over",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run } = commandWorld("commit-and-finish", ["run:mac"]);
		assert.equal(await run(), 0);
		assert.equal(
			lines[0],
			`Writes to GitHub as ${BUILDER_OF_THE_WORLDS.login}, the builder App. No reviewer run starts: no reviewer App is stored. A pull request that must get a review waits for the approval of a person.`,
		);
		assert.match(lines[2] ?? "", /^claimed attempt 1 of #7 and started alpha-7-builder-1: engine process \d+$/);
		assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
		assert.ok(
			lines.some((line) => line.startsWith(`cleaned ${RUN}: the local run is over`)),
			lines.join("\n"),
		);
		assert.equal(lines.at(-1), `This machine holds no local run of ${REPOSITORY}#7.`);
		assert.equal(
			execFileSync("git", ["--git-dir", world.bare, "show", "run/7:hello.txt"], {
				env: withoutLocalGitVariables(),
				encoding: "utf8",
			}),
			"hello.txt from the fake engine.\n",
		);
		const [pullRequest, ...more] = world.github.pullRequests;
		assert.deepEqual(more, []);
		assert.deepEqual(pullRequest && [pullRequest.head, pullRequest.base, pullRequest.title], [
			"run/7",
			"main",
			"Add hello.txt",
		]);
		assert.equal(
			pullRequest?.body,
			`Closes #7: [Add hello.txt](https://github.com/${REPOSITORY}/issues/7)\n\nThe result and what to check before you merge are in the comments below.\n\n---\n${ORIGIN(RUN)}`,
		);
		const head = world.gitIn(world.bare, "rev-parse", "run/7");
		const summary = "Added hello.txt. The issue asked for it.\n\n- `git log` shows the commit.";
		const commit = `Commit: [\`${head.slice(0, 7)}\`](https://github.com/${REPOSITORY}/commit/${head})`;
		assert.equal(pullRequest?.comments[0], `${summary}\n\n${commit}\n\n---\n${ORIGIN(RUN)}`);
		const [report, ...noStatusComment] = bodiesOnIssue(world.github);
		assert.deepEqual(noStatusComment, [], "the comment of the run is the one comment of its end");
		const [mark] = runMarksOf(world.github, 7);
		assert.equal(mark?.build, "b0b0b0b");
		const handoff = world.github.comments.find((comment) => comment.issue === 8);
		assert.ok(handoff);
		const pull = `https://github.com/${REPOSITORY}/pull/8`;
		const url = `${pull}#issuecomment-${handoff.id}`;
		assert.equal(
			withoutTheMark(report),
			`Pull request [#8](${pull}) is open for this issue. [Builder handoff](${url})\n\n---\n${ORIGIN(RUN)}`,
		);
		assert.deepEqual(marksOf(world.github), [[RUN, "ended", "ready"]]);
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac"]);
		assertTheEndIsOneCommentUnderTheLock(world);
		assert.ok(existsSync(join(recordOf(world.runsRoot), "over")));
		const task = readFileSync(join(recordOf(world.runsRoot), "task.md"), "utf8");
		assert.match(task, /- Sandbox: sandbox-exec\. Each shell command runs in a macOS sandbox/);
		assert.match(task, /\nIssue #7: Add hello\.txt\nLabels: run:mac\n\nAdd the file hello\.txt\.\n$/);
		const local = JSON.parse(readFileSync(join(recordOf(world.runsRoot), "local.json"), "utf8"));
		assert.equal(local.model, "fake/fake-model off", "the local record keeps the provider that the run started with");
		const call = JSON.parse(readFileSync(join(recordOf(world.runsRoot), "engine-call.json"), "utf8"));
		assert.deepEqual([call.role, call.cwd], ["builder", realpathSync(world.folderOf(RUN).work)]);
		const author = world.gitIn(world.bare, "log", "-1", "--format=%an <%ae>|%cn <%ce>", "run/7");
		const bot = `${BUILDER_OF_THE_WORLDS.login} <${EMAIL_OF_THE_BUILDER_OF_THE_WORLDS}>`;
		assert.equal(author, `${bot}|${bot}`);
		const identityOfTheClone = ["config", "--local", "user.email"];
		const clone = { cwd: world.folderOf(RUN).code, env: withoutLocalGitVariables() };
		const email = spawnSync("git", identityOfTheClone, { ...clone, encoding: "utf8" }).stdout.trim();
		assert.equal(email, EMAIL_OF_THE_BUILDER_OF_THE_WORLDS, "the clone has the Git identity of the builder App");
		const signing = spawnSync("git", ["config", "--local", "commit.gpgsign"], { ...clone, encoding: "utf8" });
		assert.equal(signing.stdout.trim(), "false", "commit signing is off in the clone");
	},
);

test(
	"before the engine of a run starts, the host writes the sandbox settings of the run in record/sandbox.json, and the engine gets no value in a variable of the sandbox",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, run } = commandWorld("commit-and-finish", ["run:mac"]);
		assert.equal(await run(), 0);
		const written = readFileSync(join(recordOf(world.runsRoot), "sandbox.json"), "utf8");
		const settings = JSON.parse(written);
		assert.deepEqual(Object.keys(settings).sort(), [
			"commandVariables",
			"hidden",
			"localSockets",
			"machServices",
			"name",
			"readOnly",
			"shared",
			"skills",
			"writable",
		]);
		assert.equal(settings.name, "sandbox-exec");
		assert.equal(settings.shared, join(world.runsRoot, ".shared"));
		const task = readFileSync(join(recordOf(world.runsRoot), "task.md"), "utf8");
		assert.ok(task.includes(`, and in ${settings.shared}, the folder that each run of this machine shares`), task);
		const call = JSON.parse(readFileSync(join(recordOf(world.runsRoot), "engine-call.json"), "utf8"));
		assert.equal(call.sandboxSettingsAtTheStart, written, "the file is whole when the engine starts");
		const valuesInVariables = call.variablesOfTheSandbox.map(([, value]: [string, string]) => value);
		assert.deepEqual([...new Set(valuesInVariables)], [""], "each variable of the sandbox is empty");
	},
);

test(
	"a local chat or scout grant passes only the host's repository name to the builder",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, parts, run, lines } = commandWorld();
		const key = "synthetic-chat-credential";
		const grant = {
			repository: REPOSITORY,
			model: "mlx-community/Qwen4-35B-A3B-6bit",
			key,
			address: "100.80.2.3",
			serverName: "machine.example.ts.net",
		};
		const { config } = limenFoldersOf(parts);
		for (const file of [localChatFileIn(config), localScoutFileIn(config)]) {
			writeFileSync(file, JSON.stringify(grant), { mode: 0o600 });
		}
		assert.equal(await run(), 0);
		const record = recordOf(world.runsRoot);
		const settings = JSON.parse(readFileSync(join(record, "sandbox.json"), "utf8"));
		assert.equal(settings.builderRepository, REPOSITORY);
		assert.equal(settings.scoutRepository, REPOSITORY);
		assert.equal(settings.scoutIssue, 7);
		const written = [...lines, ...filesUnder(record).map((file) => readFileSync(file, "utf8"))];
		assert.ok(written.every((text) => !text.includes(key) && !text.includes(grant.model)));
	},
);

test(
	"a second machine that loses the claim starts nothing and writes nothing",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run } = commandWorld();
		const lockOfTheOther = lockOfAnotherMachine(RUN, Date.now() + 3_600_000);
		world.github.failWhen = (argv) => {
			if (argv.includes(`repos/${REPOSITORY}/labels`) && lockIn(world.bare, 7) === undefined) {
				anotherMachineLocks(world.bare, 7, lockOfTheOther);
			}
			return undefined;
		};
		assert.equal(await run(), 0);
		assert.deepEqual(lines.slice(1), [
			"lost the claim of attempt 1 of #7: a lock holds the issue, so nothing starts here",
			`This machine holds no local run of ${REPOSITORY}#7.`,
		]);
		assert.deepEqual(lockIn(world.bare, 7), lockOfTheOther, "the lock of the other machine stays as it is");
		assert.deepEqual(bodiesOnIssue(world.github), []);
		assert.deepEqual(readdirSync(world.runsRoot), [], "no run folder");
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac"]);
	},
);

test(
	"a comment by a person during the run reaches the notes file of the run, and a comment that code wrote does not; the run does not get the note, so sawUpTo stays as it was; when the run ended, the next run of the command starts attempt 2 on the same branch with the comment in its first message; a comment that code wrote starts none; renew pushes new commits",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, onLine, run, parts } = commandWorld("wait-for-the-test");
		const record = recordOf(world.runsRoot);
		let commented = 0;
		let renewalsThatReadTheComment = 0;
		onLine.push((line) => {
			if (commented === 0 && /^renewed alpha-7-builder-1 and pushed [0-9a-f]{7}$/.test(line)) {
				world.github.addComment(7, `A pull request is open.\n\n---\n${ORIGIN("alpha-7-builder-9")}`);
				commented = world.github.addComment(7, "Please also keep the file short.").id;
				return;
			}
			renewalsThatReadTheComment += commented > 0 && line === `renewed ${RUN}` ? 1 : 0;
			if (renewalsThatReadTheComment === 1) {
				writeFileSync(join(record, "go-on"), "");
			}
		});
		assert.equal(await run({ limits: { ...PROPOSED_LIMITS, renewMs: 1500 } }), 0);
		const said = lines.join("\n");
		assert.ok(commented > 0 && renewalsThatReadTheComment > 0, said);
		assert.ok(!lines.some((line) => line.includes("steer")), said);
		assert.deepEqual(
			readdirSync(record).filter((name) => ["inbox", "sent", "read", "refused"].includes(name)),
			[],
		);
		assert.match(JSON.parse(readFileSync(join(record, "result.json"), "utf8")).summary, /^Added hello\.txt\./);
		assert.deepEqual(
			notesInTheRecord(record).map((note) => note?.text),
			["Please also keep the file short."],
		);
		assert.equal(existsSync(join(record, NOTES_GOT_FILE)), false);
		const comment = world.github.comments.find((candidate) => candidate.id === commented);
		const commentedAt = Date.parse(comment?.created_at ?? "");
		const [first] = runMarksOf(world.github, 7);
		assert.equal(first?.sawUpTo, Date.parse(world.github.issues.get(7)?.created_at ?? ""));
		assert.ok(first && first.sawUpTo < commentedAt, "the comment is newer than what the run saw");
		assert.equal(
			execFileSync("git", ["--git-dir", world.bare, "show", "run/7:early.txt"], {
				env: withoutLocalGitVariables(),
				encoding: "utf8",
			}),
			"early.txt from the fake engine.\n",
		);
		assert.deepEqual(marksOf(world.github), [[RUN, "ended", "ready"]]);

		const environment = { ...parts.environment, LIMEN_FAKE_ENGINE: "commit-and-finish" };
		assert.equal(await run({ environment }), 0);
		const second = "alpha-7-builder-2";
		assert.deepEqual(marksOf(world.github), [
			[RUN, "ended", "ready"],
			[second, "ended", "ready"],
		]);
		assert.equal(runMarksOf(world.github, 7)[1]?.sawUpTo, commentedAt);
		const task = readFileSync(join(recordOf(world.runsRoot, second), "task.md"), "utf8");
		assert.match(task, /\n## Comment by octo at .+\n\nPlease also keep the file short\.\n/);
		assert.doesNotMatch(task, /A pull request is open\./);
		assert.match(task, /^- Branch: run\/7\./m);
		assert.deepEqual(
			world.github.pullRequests.map((pull) => pull.head),
			["run/7"],
		);
		assert.equal(await run({ environment }), 0);
		assert.equal(marksOf(world.github).length, 2, "a comment that a run handled starts no third run");
	},
);

test(
	"an engine that dies ends the run as died, and the next run of the command starts a second attempt after the first step of the backoff",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run, parts } = commandWorld("die");
		assert.equal(await run(), 0);
		const ended = `ended ${RUN}: died, because the engine process ended with no handoff, and its output holds no error`;
		assert.ok(
			lines.some((line) => line.startsWith(ended)),
			lines.join("\n"),
		);
		assert.ok(
			bodiesOnIssue(world.github)
				.map(withoutTheMark)
				.includes(
					[
						`Run ${RUN} failed. Any pushed commits remain on the run's branch.`,
						"- Reason: the engine process ended with no handoff, and its output holds no error",
						`---\n${ORIGIN("loop")}`,
					].join("\n\n"),
				),
			bodiesOnIssue(world.github).join("\n\n"),
		);
		assert.deepEqual(marksOf(world.github), [[RUN, "ended", "died"]]);
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac"]);
		assert.equal(world.github.pullRequests.length, 0);
		const environment = { ...parts.environment, LIMEN_FAKE_ENGINE: "commit-and-finish" };
		assert.equal(await run({ environment }), 0);
		assert.deepEqual(marksOf(world.github), [[RUN, "ended", "died"]], "inside the backoff no run starts");
		const [firstStepMs = 0] = PROPOSED_LIMITS.retryBackoffMs;
		assert.equal(await run({ environment, now: () => Date.now() + firstStepMs }), 0);
		assert.deepEqual(marksOf(world.github), [
			[RUN, "ended", "died"],
			["alpha-7-builder-2", "ended", "ready"],
		]);
		assert.equal(world.github.pullRequests.length, 1);
	},
);

test(
	"two ambiguous creates with no PR stop publication, add needs-owner and give one manual recovery path",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run } = commandWorld();
		world.github.failWhen = (argv) =>
			argv[0] === "pr" && argv[1] === "create" ? "GraphQL: Something went wrong" : undefined;
		assert.equal(await run(), 0);
		assert.equal(existsSync(join(recordOf(world.runsRoot), PUBLICATION_RECEIPT)), false);
		assert.equal(world.github.calls.filter(({ argv }) => argv[0] === "pr" && argv[1] === "create").length, 2);
		const reason =
			"the publication stopped: gh pr create failed: GraphQL: Something went wrong; no further create will be attempted";
		assert.ok(lines.includes(`ended ${RUN}: ready, but ${reason}; the label needs-owner is set`), lines.join("\n"));
		assert.deepEqual(marksOf(world.github), [[RUN, "ended", "ready"]]);
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
		const [failure, ...more] = bodiesOnIssue(world.github);
		assert.deepEqual(more, []);
		const body = withoutTheMark(failure);
		assert.ok(body.includes(`- Reason: ${reason}`));
		const url = `https://github.com/${REPOSITORY}`;
		const head = branchHead(world.bare, "run/7");
		assert.ok(body.includes(`${url}/commit/${head}`));
		assert.ok(body.includes(`[\`run/7\`](${url}/tree/${head})`));
		assert.ok(body.includes(`[\`main\`](${url}/tree/${branchHead(world.bare, "main")})`));
		assert.ok(body.includes(`open pull request by \`${BUILDER_OF_THE_WORLDS.login}\``));
		assert.match(body, /open one by hand without overwriting a moved branch/);
		assert.ok(body.endsWith(`<!-- limen-owner-needed -->\n\n---\n${ORIGIN(RUN)}`));
		assert.equal(world.github.pullRequests.length, 0);
	},
);

test(
	"a pull request that a person opened on the branch of the run is not the pull request of the run: the publication opens none, asks the owner, and names the other one",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run } = commandWorld();
		const byAPerson = { head: "run/7", base: "main", title: "Mine", body: "", author: "eve", comments: [] };
		world.github.pullRequests.push({ ...newPullRequestFields(8), ...byAPerson, commentAuthors: [] });
		assert.equal(await run(), 0);
		assert.equal(
			world.github.calls.some(({ argv }) => argv[0] === "pr" && argv[1] === "create"),
			false,
		);
		const reason =
			"the publication stopped: pull request #8 does not match the expected author, source branch or default base";
		assert.ok(lines.includes(`ended ${RUN}: ready, but ${reason}; the label needs-owner is set`), lines.join("\n"));
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
		assert.deepEqual(
			world.github.pullRequests.map((pull) => [pull.number, pull.author, pull.comments.length]),
			[[8, "eve", 0]],
		);
		assert.ok(bodiesOnIssue(world.github).some((body) => body.includes(`- Reason: ${reason}`)));
	},
);

test("a missing provider bridge leaves the issue and its attempts untouched", TEST_THAT_STARTS_PROCESSES, async () => {
	const { world, lines, parts } = commandWorld();
	const code = await runOneIssue(parts, { repository: REPOSITORY, issue: 7, machine: "studio" });
	assert.equal(code, 0);
	assert.match(lines.join("\n"), /claim-and-start failed: The provider pi-claude needs the package pi-claude-bridge/);
	assert.deepEqual(marksOf(world.github), []);
	assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac"]);
	assert.deepEqual(bodiesOnIssue(world.github), []);
});

test(
	"a run gets the bridge that the configuration names: a named path that does not exist stops the start, and the reason names the path",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, parts } = commandWorld();
		const gone = join(world.runsRoot, "no-bridge-here");
		const engine = { bridge: gone };
		assert.equal(await runOneIssue(parts, { repository: REPOSITORY, issue: 7, machine: "studio", engine }), 0);
		const reason = `The provider pi-claude needs the bridge, and its path ${gone} does not exist.`;
		assert.ok(lines.join("\n").includes(reason));
		assert.deepEqual(marksOf(world.github), []);
	},
);

test(
	"an issue that a person closes during the run ends the run as stopped with one comment that says so and holds the ended mark, and the same action ends its process tree and the local run, so the stop-local of that tick finds nothing to end",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, onLine, run } = commandWorld("sleep");
		onLine.push((line) => {
			const issue = world.github.issues.get(7);
			if (issue && line.startsWith("claimed attempt 1")) {
				issue.state = "closed";
			}
		});
		assert.equal(await run(), 0);
		const pid = JSON.parse(readFileSync(join(recordOf(world.runsRoot), "local.json"), "utf8")).pid;
		const eachLineOnce = lines.slice(3).filter((line, index, all) => line !== all[index + 1]);
		assert.deepEqual(
			eachLineOnce.map((line) => line.replace(/ in \/.*$/, "")),
			[
				`ended ${RUN}: stopped, because the issue is closed; the engine process ${pid} ended on SIGTERM; the local run is over with no push, and its folder stays`,
				`stop-local ${RUN}: an action before this one ended the local run in this tick`,
				`This machine holds no local run of ${REPOSITORY}#7.`,
			],
		);
		assert.deepEqual(marksOf(world.github), [[RUN, "ended", "stopped"]]);
		assert.deepEqual(bodiesOnIssue(world.github).map(withoutTheMark), [
			`Limen stopped ${RUN} because this issue closed. Any pushed commits remain on the run's branch.` +
				`\n\n---\n${ORIGIN("loop")}`,
		]);
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac"]);
		await until(() => !processAlive(pid), "Node collects the engine that ended on SIGTERM");
	},
);

test(
	"when the handoff is written and the engine still lives, the host ends the engine before it pushes, so the branch holds only the work of the handoff",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, parts, run } = commandWorld("finish-then-commit-again");
		const record = recordOf(world.runsRoot);
		const engineAliveAtThePush: boolean[] = [];
		const pushThatGivesALiveEngineTimeToCommit: Exec = (call) => {
			const pushesTheBranch = call.argv.includes("push") && !call.argv.some((each) => each.includes(LOCKS));
			if (pushesTheBranch && existsSync(join(record, "result.json"))) {
				const engine = JSON.parse(readFileSync(join(record, "local.json"), "utf8")).pid;
				engineAliveAtThePush.push(processAlive(engine));
			}
			if (engineAliveAtThePush.at(-1)) {
				writeFileSync(join(record, "go-on"), "");
				waitWithoutTheEventLoop(() => existsSync(join(record, "late-commit-done")), LONGEST_WAIT_FOR_A_LATE_COMMIT_MS);
			}
			return parts.git(call);
		};
		assert.equal(await run({ git: pushThatGivesALiveEngineTimeToCommit }), 0);
		assert.deepEqual(engineAliveAtThePush, [false], "the engine was gone when the push started");
		assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
		const published = execFileSync("git", ["--git-dir", world.bare, "ls-tree", "--name-only", "run/7"], {
			env: withoutLocalGitVariables(),
			encoding: "utf8",
		});
		assert.deepEqual(
			["hello.txt", "late.txt"].map((file) => published.split("\n").includes(file)),
			[true, false],
		);
		const pid = JSON.parse(readFileSync(join(record, "local.json"), "utf8")).pid;
		assert.equal(processAlive(pid), false);
		assert.equal(existsSync(join(record, "late-commit-done")), false, "the engine made no commit after its handoff");
		assert.ok(
			lines.some((line) => line.startsWith(`stopped the engine of ${RUN}`)),
			lines.join("\n"),
		);
	},
);

for (const { name, writtenMs, ticks, waits } of [
	{
		name: "a handoff in the same clock millisecond starts at age zero and keeps its fractional time until expiry",
		writtenMs: 0.75,
		ticks: [0, 5000, 5001],
		waits: [0, 4999],
	},
	{
		name: "a handoff at a whole millisecond waits until exactly five seconds",
		writtenMs: 0,
		ticks: [0, 4999, 5000],
		waits: [0, 4999],
	},
	{
		name: "a handoff a full millisecond in the future does not extend the engine's grace",
		writtenMs: 0,
		ticks: [-1],
		waits: [],
	},
]) {
	test(name, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, lines, run } = commandWorld("finish-then-commit-again");
		const record = recordOf(world.runsRoot);
		const result = join(record, "result.json");
		const baseMs = Math.floor(Date.now() / 1000) * 1000;
		const stopped = `stopped the engine of ${RUN}`;
		let tick: number | undefined;
		const sleep = async () => {
			if (tick === undefined) {
				await until(() => existsSync(result), "the engine writes its handoff", WAIT_FOR_A_CHILD_PROCESS_MS);
				const written = (baseMs + writtenMs) / 1000;
				utimesSync(result, written, written);
				assert.equal(Number.isInteger(statSync(result).mtimeMs), writtenMs === 0);
			}
			if (ticks.length === 0 || lines.at(-1)?.startsWith(stopped)) {
				const pid = JSON.parse(readFileSync(join(record, "local.json"), "utf8")).pid;
				await until(() => !processAlive(pid), "the host stops the engine");
				return;
			}
			tick = ticks.shift();
		};
		try {
			assert.equal(await run({ now: () => baseMs + (tick ?? -1), sleep }), 0);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
		const waiting = `waits for the engine of ${RUN} to end by itself: its handoff is `;
		assert.deepEqual(
			lines.filter((line) => line.startsWith(waiting)),
			waits.map((age) => `${waiting}${age} ms old`),
		);
		assert.equal(lines.filter((line) => line.startsWith(stopped)).length, 1);
		assert.deepEqual(
			world.github.pullRequests.map((pull) => pull.comments.length),
			[1],
		);
		assertTheEndIsOneCommentUnderTheLock(world);
	});
}

test(
	"an engine that ends by itself soon after its handoff is not stopped: the host waits for it, then publishes",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { lines, run } = commandWorld("finish-then-end-soon");
		assert.equal(await run(), 0);
		assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
		assert.ok(
			lines.some((line) => line.startsWith(`waits for the engine of ${RUN} to end by itself`)),
			lines.join("\n"),
		);
		assert.equal(
			lines.some((line) => line.startsWith(`stopped the engine of ${RUN}`)),
			false,
			lines.join("\n"),
		);
	},
);
