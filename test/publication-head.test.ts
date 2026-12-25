import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LOCAL_RUN_FILE, RESULT_FILE } from "../extension/record.ts";
import { lockReference } from "../github/claim.ts";
import { processAlive } from "../host/process.ts";
import { localRunText, readLocalRun } from "../host/run-folder.ts";
import { commandWorld } from "./command-world.ts";
import { newPullRequestFields, runMarksOf } from "./fake-gh.ts";
import { until, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";

const RUN = "alpha-7-builder-1";

function withOpenPullRequest() {
	const command = commandWorld();
	const { github } = command.world;
	github.pullRequests.push({
		...newPullRequestFields(8),
		head: "run/7",
		base: "main",
		title: "Add hello.txt",
		body: "Closes #7",
		author: github.writer.login,
		comments: [],
		commentAuthors: [],
	});
	return command;
}

for (const shadowed of [false, true]) {
	test(`creation checks the remote commit before writing, without a post-release lookup (shadowed: ${shadowed})`, async () => {
		const { world, run, lines, parts } = commandWorld();
		const folder = world.folderOf(RUN);
		const git = (call: Parameters<typeof parts.git>[0]) => {
			if (shadowed && call.argv.at(-1)?.endsWith(":refs/heads/run/7")) {
				const head = world.gitIn(folder.code, "rev-parse", "HEAD");
				const other = world.gitIn(folder.code, "commit-tree", "HEAD^{tree}", "-p", "HEAD^", "-m", "Other commit");
				world.gitIn(folder.code, "branch", head, other);
			}
			return parts.git(call);
		};
		let extra = 0;
		const gh = (call: Parameters<typeof parts.gh>[0]) => {
			if (call.argv.at(-1)?.endsWith("&head=octo:run/7") && world.github.pullRequests.length) {
				extra++;
			}
			return parts.gh(call);
		};
		assert.equal(await run({ git, gh }), 0);
		assert.equal(extra, 0);
		if (shadowed) {
			assert.match(lines.join("\n"), /the remote branch is not at the pushed commit/);
			assert.equal(world.github.pullRequests.length, 0);
		} else {
			assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
			assert.equal(world.github.pullRequests[0]?.comments.length, 1);
		}
		const head = world.gitIn(folder.code, "rev-parse", "HEAD");
		assert.equal(readLocalRun(folder.record)?.pushed, head);
		assert.equal(world.gitIn(world.bare, "rev-parse", "run/7") === head, !shadowed);
		assert.equal(parts.git({ cwd: world.bare, argv: ["cat-file", "-e", head] }).status === 0, !shadowed);
	});
}

for (const observed of ["different head", "no listed head", "matching head"]) {
	test(`publication skips the push (${observed}): only a matching remote revision confirms it`, async () => {
		const { world, run } = withOpenPullRequest();
		assert.equal(await run(), 0);
		const facts = readLocalRun(world.folderOf(RUN).record);
		const [pull] = world.github.pullRequests;
		assert.ok(facts && pull);
		if (observed === "no listed head") {
			pull.state = "closed";
		}
		world.github.addComment(7, "Please change the file again.");
		const second = world.folderOf("alpha-7-builder-2");
		let head: string | undefined;
		const sleep = async () => {
			if (head !== undefined) {
				return;
			}
			const local = readLocalRun(second.record);
			assert.ok(local);
			await until(() => !processAlive(local.pid), "second engine exit", WAIT_FOR_A_CHILD_PROCESS_MS);
			assert.ok(existsSync(join(second.record, RESULT_FILE)));
			head = world.gitIn(second.code, "rev-parse", "HEAD");
			if (observed === "matching head") {
				world.gitIn(second.code, "push", "--quiet", "origin", local.branch);
			}
			writeFileSync(join(second.record, LOCAL_RUN_FILE), localRunText({ ...local, pushed: head }));
		};
		assert.equal(await run({ sleep }), 0);
		assert.ok(head && head !== facts.pushed);
		const matches = observed === "matching head";
		assert.equal(world.gitIn(world.bare, "rev-parse", facts.branch), matches ? head : facts.pushed);
		assert.equal(world.github.pullRequests.flatMap((each) => each.comments).length, matches ? 2 : 1);
		assert.equal(runMarksOf(world.github, 7)[1]?.publicationFailed, matches ? undefined : true);
	});
}

test("a stale PR listing permits the update only after the branch and lock check", async () => {
	const { world, run, lines, parts } = withOpenPullRequest();
	const { github, bare } = world;
	const [pull] = github.pullRequests;
	assert.ok(pull);
	pull.reportedHead = world.gitIn(bare, "rev-parse", "main");
	let listings = 0;
	let checks = 0;
	const gh = (call: Parameters<typeof parts.gh>[0]) => {
		if (call.argv.at(-1)?.endsWith("&head=octo:run/7")) {
			listings++;
		}
		return parts.gh(call);
	};
	const git = (call: Parameters<typeof parts.git>[0]) => {
		if (listings && call.argv.includes("ls-remote")) {
			checks++;
			assert.ok(call.argv.includes(lockReference(7)) && call.argv.includes("refs/heads/run/7"));
		}
		return parts.git(call);
	};
	assert.equal(await run({ gh, git }), 0);
	assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
	const head = world.gitIn(bare, "rev-parse", "run/7");
	assert.notEqual(head, pull.reportedHead);
	assert.equal(listings, 1);
	assert.equal(checks, 1);
	assert.equal(github.pullRequests.length, 1);
	assert.equal(pull.comments.length, 1);
	assert.ok(pull.comments[0]?.includes(`/commit/${head}`));
	const marks = runMarksOf(github, 7);
	assert.equal(marks.length, 1);
	assert.equal(marks[0]?.outcome, "ready");
	assert.equal(marks[0]?.commit, head);
	assert.equal(marks[0]?.publicationFailed, undefined);
});

test("a remote branch moved after the push stops the update", async () => {
	const { world, run } = withOpenPullRequest();
	assert.equal(await run(), 0);
	const facts = readLocalRun(world.folderOf(RUN).record);
	assert.ok(facts);
	world.github.addComment(7, "Please change the file again.");
	let pushed: string | undefined;
	world.github.failWhen = (argv) => {
		if (argv.some((arg) => arg.endsWith("&head=octo:run/7"))) {
			pushed = world.gitIn(world.bare, "rev-parse", facts.branch);
			world.gitIn(world.bare, "update-ref", `refs/heads/${facts.branch}`, facts.pushed);
		}
		return undefined;
	};
	assert.equal(await run(), 0);
	assert.ok(pushed && pushed !== facts.pushed);
	assert.equal(world.github.pullRequests[0]?.comments.length, 1);
	assert.equal(runMarksOf(world.github, 7)[1]?.publicationFailed, true);
	assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
	assert.match(world.github.comments.at(-1)?.body ?? "", /remote branch is not at the pushed commit/);
});
