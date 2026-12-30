import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LANDING_LEASE } from "../github/landing-lease.ts";
import type { runArtifactStep } from "../host/artifact-step.ts";
import { execOf, succeeded } from "../host/exec.ts";
import { type Batch, type Verification, verifyLanding } from "../host/landing-check.ts";
import { watchCommand } from "../host/watch.ts";
import { branchHead, type FakePullRequest, newPullRequestFields, pollOf, requestsOf } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { mergeWorld } from "./merge-world.ts";
import { IDENTITY } from "./repository-templates.ts";
import { ALPHA, FAKE_MODEL, LIMITS_WITH_A_RETRY_AT_ONCE, minutesAgo, pass } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const rule = JSON.stringify({ merge: "ready" });
const mergeCheck = { [ALPHA]: { command: "npm run check", timeoutMs: 42_000 } };
const BETA = "octo/beta";
const repositories = [ALPHA, BETA];
const config = { repositories, places: ["lab"], engine: FAKE_MODEL, mergeCheck };
const tree = "a".repeat(40);

function lane(policy = rule) {
	const { world, github, pull, stopAfter } = mergeWorld(api, { rule: policy, otherRepositories: [BETA] });
	world.writeConfig(config);
	const bare = world.repositories[0]?.bare ?? "";
	assert.ok(bare);
	const git = execOf("git");
	const remote = (...argv: string[]) => succeeded(git({ cwd: bare, argv }), "git").trim();
	const commit = (name: string) => remote(...IDENTITY, "commit-tree", "main^{tree}", "-p", "main", "-m", name);
	const move = (branch: string, name: string) => {
		const head = commit(name);
		remote("update-ref", `refs/heads/${branch}`, head);
		return head;
	};
	pull.mergeableState = "clean";
	const head = move(pull.head, "first");
	function change(branch: string, file: string, text: string) {
		const blob = succeeded(git({ cwd: bare, argv: ["hash-object", "-w", "--stdin"], stdin: text }), "blob").trim();
		remote("read-tree", "main");
		remote("update-index", "--add", "--cacheinfo", "100644", blob, file);
		const tip = remote(...IDENTITY, "commit-tree", remote("write-tree"), "-p", "main", "-m", file);
		remote("update-ref", `refs/heads/${branch}`, tip);
		return tip;
	}
	const batches: Batch[] = [];
	const verify: typeof verifyLanding = async (_, batch) => {
		batches.push(batch);
		return pass(batch);
	};
	Object.assign(world.parts, { git, verifyLanding: verify });
	const merged: number[] = [];
	github.mergeIntoBase = (member) => {
		merged.push(member.number);
		member.mergeCommit = move("main", `land ${member.number}`);
	};
	function add(issue: number, number: number) {
		const mark = github.comments[0];
		assert.ok(mark);
		github.addIssue({ number: issue, labels: ["run:mac"], created_at: minutesAgo(10) });
		github.addComment(issue, mark.body.replaceAll("alpha-7-", `alpha-${issue}-`), { user: mark.user });
		const next: FakePullRequest = {
			...pull,
			...newPullRequestFields(number),
			mergeableState: "clean",
			head: `run/${issue}`,
			body: `Closes #${issue}`,
		};
		move(next.head, `change ${issue}`);
		github.pullRequests.push(next);
		return next;
	}
	const watch = async (ticks: number) => {
		stopAfter(ticks);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		return world.lines.join("\n");
	};
	const lease = () => remote("for-each-ref", "--format=%(objectname)", LANDING_LEASE);
	return {
		world,
		github,
		pull,
		batches,
		merged,
		add,
		change,
		move,
		head,
		lease,
		watch,
		remote,
		integration: integrationFor(world, batches),
		main: () => branchHead(bare, "main"),
	};
}

function integrationFor(world: ReturnType<typeof mergeWorld>["world"], batches: Batch[]) {
	return (answer: string, execute: typeof runArtifactStep) => {
		const engine = join(world.parts.home, "integrate");
		const calls = `${engine}.calls`;
		const script = [
			"#!/bin/sh",
			"set -e",
			'echo "$@" >> "$0.calls"',
			'test -z "$GH_TOKEN"',
			"test -d work/code/.git",
			'cp integration.md "$0.input"',
			`echo '${answer}'`,
		];
		writeFileSync(engine, script.join("\n"), { mode: 0o700 });
		const sleep = world.parts.sleep;
		let active: Promise<Verification> | undefined;
		const verify: typeof verifyLanding = (host, batch, stop, confirm, _, integrate) => {
			batches.push(batch);
			active = verifyLanding(host, batch, stop, confirm, execute, integrate);
			return active;
		};
		const wait: typeof sleep = async (ms, signal) => {
			await active;
			await sleep(ms, signal);
		};
		Object.assign(world.parts.environment, { LIMEN_ENGINE_BINARY: engine });
		Object.assign(world.parts, { verifyLanding: verify, sleep: wait });
		return () => readFileSync(calls, "utf8").trim().split("\n");
	};
}

test("one lease covers the ready set across places, later work waits and another repository keeps polling", async () => {
	const { world, github, batches, merged, add, head, lease, watch, main } = lane();
	add(8, 2);
	const initial = main();
	const waiting = Promise.withResolvers<void>();
	const verify: typeof verifyLanding = async (_, batch, signal) => {
		batches.push(batch);
		signal.addEventListener("abort", () => waiting.resolve(), { once: true });
		await waiting.promise;
		return pass(batch);
	};
	Object.assign(world.parts, { verifyLanding: verify });
	world.afterEachTick.push((tick) => {
		if (tick.number === 2) {
			assert.ok(lease(), world.lines.join("\n"));
			add(9, 3);
		}
		if (tick.number === 4) {
			assert.ok(requestsOf(tick.calls).includes(pollOf(BETA)));
			assert.equal(batches.length, 1);
			assert.deepEqual(merged, []);
			waiting.resolve();
		}
	});
	const said = await watch(8);
	assert.equal(batches[0]?.base, initial);
	assert.equal(batches[0]?.heads[0]?.head, head);
	assert.deepEqual(batches[0]?.check, mergeCheck[ALPHA]);
	assert.deepEqual(
		batches.map(({ heads }) => heads.map(({ pullRequest }) => pullRequest)),
		[[1, 2], [3]],
		said,
	);
	assert.deepEqual(merged, [1, 2, 3], said);
	assert.deepEqual(github.deletedBranches, ["run/7", "run/8", "run/9"]);
	assert.equal(lease(), "");
	assert.doesNotMatch(said, /started .*builder/);
});

for (const count of [1, 2]) {
	test(`a stale PR base and preview do not block member ${count} of a batch of ${count}`, async () => {
		const { github, pull, add, main, move, merged, batches, watch } = lane();
		const cached = count === 1 ? pull : add(8, 2);
		const before = main();
		assert.ok(before);
		cached.reportedBase = before;
		const base = count === 1 ? move("main", "another merge") : before;
		github.previewTree = (member) => (member === cached ? "b".repeat(40) : tree);
		const said = await watch(4);
		assert.deepEqual(merged, count === 1 ? [1] : [1, 2], said);
		assert.equal(batches.length, 1, said);
		assert.equal(batches[0]?.base, base);
	});
}

test("a change to the main ref during the stale preview read still stops the merge", async () => {
	const { github, pull, main, move, merged, watch } = lane();
	const before = main();
	assert.ok(before);
	pull.reportedBase = before;
	move("main", "before verification");
	github.previewTree = () => {
		move("main", "after verification");
		return tree;
	};
	const said = await watch(3);
	assert.deepEqual(merged, [], said);
	assert.match(said, /Landing lease, main or the lock of #7 changed/);
});

test("a stop while checking cannot authorize a different subset of the clean members", async () => {
	const { world, github, add, merged, watch } = lane();
	add(8, 2);
	add(9, 3);
	const verify: typeof verifyLanding = async () => {
		github.issues.get(7)?.labels.push("stop");
		return { passed: true, included: [1, 3], conflicts: [2], trees: { 1: tree, 3: tree } };
	};
	Object.assign(world.parts, { verifyLanding: verify });
	const said = await watch(3);
	assert.deepEqual(merged, [], said);
	assert.match(said, /deferred conflicting pull requests: 2/);
});

test("one integration combines both document additions on the PR, then the new head passes separately", async () => {
	const { world, github, merged, add, watch, remote, change, integration, batches } = lane();
	const conflicting = add(8, 2);
	github.previewTree = (pull) => remote("rev-parse", `${pull.head}^{tree}`);
	const first = change("run/7", "notes.md", "First\n");
	const second = change("run/8", "notes.md", "Second\n");
	const checked: string[] = [];
	const calls = integration('{"combine":2}', async (_, __, { cwd }) => {
		checked.push(readFileSync(join(cwd, "notes.md"), "utf8"));
		return "";
	});
	github.mergeIntoBase = (member) => {
		merged.push(member.number);
		const tip = remote("rev-parse", member.head);
		remote("update-ref", "refs/heads/main", tip);
		member.mergeCommit = tip;
		if (member.number === 1) {
			conflicting.mergeableState = "dirty";
		}
	};
	world.afterEachTick.push(() => {
		if (conflicting.mergeableState === "dirty" && remote("rev-parse", conflicting.head) !== second) {
			conflicting.mergeableState = "clean";
		}
	});
	const said = await watch(8);
	assert.deepEqual(checked, ["First\n", "First\nSecond\n"], said);
	assert.deepEqual(merged, [1, 2], said);
	assert.equal(remote("show", "main:notes.md"), "First\nSecond");
	assert.equal(remote("show", "-s", "--format=%P", "main"), `${second} ${first}`);
	assert.equal(batches[1]?.heads[0]?.head, remote("rev-parse", "main"));
	assert.equal(calls().length, 1);
	assert.match(calls()[0] ?? "", /--no-session --no-tools .*--no-context-files @/);
});

test("a failed check drops only the named head, posts once and leaves it for its own worker", async () => {
	const { world, github, merged, add, watch, integration, change, batches, remote } = lane();
	github.previewTree = (pull) => remote("rev-parse", `${pull.head}^{tree}`);
	add(8, 2);
	const bad = change("run/8", "broken.ts", "broken\n");
	let checks = 0;
	const calls = integration(
		'{"drop":2,"diagnosis":"broken.ts fails @octo <!-- limen-run -->"}',
		async (_, __, options) => {
			checks++;
			if (checks === 1) {
				options.logTail?.("  broken.ts fails\n  expected 3, saw 2\n");
				throw Error("check failed");
			}
			return "";
		},
	);
	const said = await watch(8);
	assert.equal(checks, 2, said);
	assert.deepEqual(merged, [1], said);
	assert.equal(batches.length, 1, said);
	assert.equal(calls().length, 1);
	const input = readFileSync(join(world.parts.home, "integrate.input"), "utf8");
	const evidence = JSON.parse(input.trimEnd().split("\n").at(-1) ?? "");
	assert.equal(evidence.output, "  broken.ts fails\n  expected 3, saw 2\n");
	assert.equal(evidence.candidates[1].head, bad);
	assert.match(evidence.candidates[1].diff, /\+broken\n/);
	const comments = github.comments.filter(({ body }) => body.includes("broken.ts fails"));
	assert.equal(comments.length, 1);
	assert.equal(comments[0]?.issue, 8);
	const body = comments[0]?.body ?? "";
	assert.ok(body.includes(bad));
	assert.match(body, /Run loop · studio/);
	assert.match(body, /`@octo`/);
	assert.doesNotMatch(body, /<!-- limen-run/);
});

for (const reason of ["head", "main", "rule", "grant", "hold", "closed", "checks", "lease", "tree"]) {
	test(`a pass cannot authorize a merge after a change: ${reason}`, async () => {
		const { world, github, pull, move, merged, batches, watch, head, remote } = lane();
		world.afterEachTick.push(({ number }) => {
			if (number !== 2) {
				return;
			}
			switch (reason) {
				case "head":
					move(pull.head, "changed");
					break;
				case "main":
					move("main", "another merge");
					break;
				case "rule":
					github.repositoryFiles.set(".github/limen.json", '{"merge":"owner"}');
					break;
				case "grant":
					world.writeConfig({ repositories, places: ["lab"] });
					break;
				case "hold":
					github.issues.get(7)?.labels.push("needs-owner");
					break;
				case "closed":
					pull.state = "closed";
					break;
				case "checks":
					github.combinedStatuses.set(head, { state: "pending", statuses: [{ context: "build", state: "pending" }] });
					break;
				case "tree":
					github.previewTree = () => "b".repeat(40);
					break;
				case "lease":
					remote("update-ref", LANDING_LEASE, head);
					break;
			}
		});
		const said = await watch(3);
		assert.equal(batches.length, 1, said);
		assert.deepEqual(merged, [], said);
	});
}

test("a watch without a sandbox combines local and other assignments on the polled default branch", async () => {
	const { world, github, pull, remote, add, change, batches, merged, lease, watch, integration } = lane();
	world.writeConfig({ repositories, places: ["mac"], engine: FAKE_MODEL, sandbox: "none" });
	const branch = "release/stable";
	const base = change(branch, "base", "stable");
	github.defaultBranch = branch;
	pull.base = branch;
	add(8, 2);
	Object.assign(github.issues.get(8) ?? {}, { labels: ["run:lab"] });
	change("run/7", "one", "first");
	change("run/8", "two", "second");
	const preview = (member: FakePullRequest) => remote("merge-tree", "--write-tree", branch, member.head);
	github.previewTree = preview;
	github.mergeIntoBase = (member) => {
		assert.ok(lease());
		merged.push(member.number);
		member.mergeCommit = remote(...IDENTITY, "commit-tree", preview(member), "-p", branch, "-m", member.title);
		remote("update-ref", `refs/heads/${branch}`, member.mergeCommit);
	};
	integration("{}", async () => assert.fail("no command"));
	const said = await watch(4);
	assert.deepEqual(merged, [1, 2], said);
	assert.equal(batches.length, 1);
	assert.equal(batches[0]?.check, undefined);
	assert.equal(batches[0]?.base, base);
	assert.equal(remote("show", `${branch}:base`), "stable");
	assert.equal(remote("show", `${branch}:one`), "first");
	assert.equal(remote("show", `${branch}:two`), "second");
	assert.equal(lease(), "");
});

test("a conflict without a command still reserves one integration and diagnoses the dropped head", async () => {
	const { world, github, merged, add, watch, integration, change, remote } = lane();
	world.writeConfig({ repositories, places: ["lab"], engine: FAKE_MODEL, sandbox: "none" });
	add(8, 2);
	change("run/7", "one", "first");
	change("run/8", "one", "second");
	github.previewTree = (pull) => remote("rev-parse", `${pull.head}^{tree}`);
	const calls = integration('{"drop":2,"diagnosis":"conflicting edits"}', async () => assert.fail("no command"));
	const said = await watch(6);
	assert.deepEqual(merged, [1], said);
	assert.equal(calls().length, 1);
	assert.equal(github.comments.filter(({ body }) => body.includes("conflicting edits")).length, 1);
});

test("a command-free singleton rejects a different fresh preview tree or default branch", async () => {
	for (const change of ["tree", "branch"]) {
		const { world, github, merged, batches, watch, pull, remote } = lane();
		world.writeConfig({ repositories, places: ["lab"] });
		world.afterEachTick.push(({ number }) => {
			if (number !== 2) {
				return;
			}
			if (change === "tree") {
				github.previewTree = () => "b".repeat(40);
			} else {
				remote("update-ref", "refs/heads/trunk", "main");
				github.defaultBranch = "trunk";
				pull.base = "trunk";
			}
		});
		const said = await watch(3);
		assert.equal(batches.length, 1, said);
		assert.deepEqual(merged, [], said);
		assert.match(said, change === "tree" ? /differ from the checked batch/ : /no current landing decision/);
	}
});

test("adding a command during verification prevents a command-free landing until restart", async () => {
	const { world, merged, batches, watch } = lane();
	world.writeConfig({ repositories, places: ["lab"] });
	world.afterEachTick.push(({ number }) => {
		if (number === 2) {
			world.writeConfig(config);
		}
	});
	const said = await watch(5);
	assert.equal(batches.length, 1, said);
	assert.deepEqual(merged, [], said);
});

test("a test merge cannot prove what replaying multiple commits would land", async () => {
	for (const count of [1, 2]) {
		const { pull, merged, watch } = lane('{"merge":"ready","method":"rebase"}');
		pull.commitCount = count;
		const said = await watch(3);
		assert.deepEqual(merged, count === 1 ? [1] : [], said);
	}
});

test("the final read rejects a retarget between two verified merges", async () => {
	const { github, merged, add, watch } = lane();
	const second = add(8, 2);
	const advance = github.mergeIntoBase;
	github.mergeIntoBase = (member) => {
		advance(member);
		second.base = "other";
	};
	const said = await watch(3);
	assert.deepEqual(merged, [1], said);
	assert.match(said, /cannot confirm the pull request #2 targets/);
});

for (const reason of ["stop", "shutdown"]) {
	test(`${reason} cancels the last candidate and releases the lease without merging`, async () => {
		const { world, github, merged, lease, watch } = lane();
		let stopped: string | undefined;
		const verify: typeof verifyLanding = async (_, batch, signal) => {
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			stopped = world.controller.signal.aborted ? "shutdown" : "stop";
			return pass(batch);
		};
		Object.assign(world.parts, { verifyLanding: verify });
		world.afterEachTick.push(({ number }) => {
			if (reason === "stop" && number === 2) {
				github.issues.get(7)?.labels.push("stop");
			}
		});
		const said = await watch(5);
		assert.equal(stopped, reason, said);
		assert.deepEqual(merged, []);
		assert.equal(lease(), "");
	});
}

test("the watch can retry the command, not the model, after an invalid answer", async () => {
	const { integration, watch, batches, merged, github } = lane();
	const calls = integration('{"drop":1,"diagnosis":"not allowed","patch":"new code"}', async () => {
		throw Error("failed");
	});
	const said = await watch(10);
	assert.ok(batches.length >= 2, said);
	assert.match(said, /No applicable landing decision/);
	assert.match(said, /already reserved/);
	assert.equal(calls().length, 1);
	assert.deepEqual(merged, []);
	assert.equal(github.comments.length, 1);
});

test("watches share three failures until a new build retries the same batch", async () => {
	const { world, batches, merged, watch } = lane();
	const verify: typeof verifyLanding = async (_, batch) => {
		batches.push(batch);
		return { ...pass(batch), passed: false, problem: "checks failed" };
	};
	const old = { ...world.parts, limits: LIMITS_WITH_A_RETRY_AT_ONCE, verifyLanding: verify };
	for (const [hostName, message] of [
		["studio.local", /landing attempt 1 failed/],
		["lab.local", /landing stopped after 3 failed checks/],
	] as const) {
		const stop = new AbortController();
		world.afterEachTick.push(({ number }) => {
			if (number >= 15 || world.lines.some((line) => message.test(line))) {
				stop.abort();
			}
		});
		assert.equal(await watchCommand([], { ...old, hostName }, stop.signal), 0);
		assert.match(world.lines.join("\n"), message);
	}
	assert.equal(batches.length, 3);
	assert.equal(new Set(batches.map(({ key }) => key)).size, 1);
	Object.assign(world.parts, { build: "c0c0c0c" });
	const said = await watch(world.ticks.length + 4);
	assert.deepEqual(merged, [1], said);
	assert.equal(batches.length, 4);
	assert.notEqual(batches[3]?.key, batches[0]?.key);
});

test("a failing batch backs off while a different head can be checked immediately", async () => {
	const { world, merged, batches, watch, move, pull } = lane();
	const verify: typeof verifyLanding = async (_, batch) => {
		batches.push(batch);
		return { ...pass(batch), passed: false, problem: "checks failed" };
	};
	Object.assign(world.parts, { verifyLanding: verify });
	world.afterEachTick.push(({ number }) => {
		if (number === 5) {
			move(pull.head, "next");
		}
	});
	const said = await watch(8);
	assert.equal(batches.length, 2, said);
	assert.notEqual(batches[0]?.key, batches[1]?.key);
	assert.deepEqual(merged, []);
	assert.match(said, /landing deferred after 1 failed/);
});
