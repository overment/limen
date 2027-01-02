import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LANDING_LEASE } from "../github/landing-lease.ts";
import type { runArtifactStep } from "../host/artifact-step.ts";
import { execOf, succeeded } from "../host/exec.ts";
import { type Batch, type Verification, verifyLanding } from "../host/landing-check.ts";
import { watchCommand } from "../host/watch.ts";
import { branchHead, type FakePullRequest, newPullRequestFields, pollOf, requestsOf } from "./fake-gh.ts";
import { reviewOn } from "./fake-gh-pulls.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { mergeWorld, REVIEWER_BOT } from "./merge-world.ts";
import { IDENTITY } from "./repository-templates.ts";
import { ALPHA, FAKE_MODEL, LIMITS_WITH_A_RETRY_AT_ONCE, minutesAgo, pass } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const rule = JSON.stringify({ merge: "ready" });
const mergeCheck = { [ALPHA]: { command: "npm run check", timeoutMs: 42_000 } };
const BETA = "octo/beta";
const repositories = [ALPHA];
const config = { repositories, places: ["lab"], engine: FAKE_MODEL, mergeCheck };
const tree = "a".repeat(40);

function lane(policy = rule, ...otherRepositories: string[]) {
	const { world, github, pull, stopAfter } = mergeWorld(api, { rule: policy, otherRepositories });
	world.writeConfig({ ...config, repositories: [ALPHA, ...otherRepositories] });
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
	return (answer: string, execute: typeof runArtifactStep, requests: readonly string[] = []) => {
		const engine = join(world.parts.home, "integrate");
		const calls = `${engine}.calls`;
		const script = [
			"#!/bin/sh",
			"set -e",
			'echo "$@" >> "$0.calls"',
			'test -z "$GH_TOKEN"',
			"test -d work/code/.git",
			'cp integration.md "$0.input"',
			'cp AGENTS.override.md "$0.system"',
			"IFS= read -r tools <&3",
			'echo "$tools" > "$0.tools"',
			`echo '{"ready":true}' >&3`,
			...requests.flatMap((request) => [
				`printf '%s\\n' '${request}' >&3`,
				"IFS= read -r reply <&3",
				'printf "%s\\n" "$reply" >> "$0.replies"',
			]),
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
	const { world, github, batches, merged, add, head, lease, watch, main } = lane(rule, BETA);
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
	assert.ok(!world.calls.some(({ argv }) => argv.some((arg) => arg.includes("query LandingFamily"))));
	assert.deepEqual(github.deletedBranches, ["run/7", "run/8", "run/9"]);
	assert.equal(lease(), "");
	assert.doesNotMatch(said, /started .*builder/);
});

test("an approved clean draft stays out of the verified batch until marked ready on the same head", async () => {
	const { world, github, add, batches, merged, watch, remote } = lane('{"merge":"approved"}');
	const draft = add(8, 2);
	draft.draft = true;
	for (const pull of github.pullRequests) {
		reviewOn(github, pull.number, { state: "APPROVED", user: REVIEWER_BOT, commit_id: remote("rev-parse", pull.head) });
	}
	world.afterEachTick.push(({ number }) => {
		if (number === 3) {
			assert.deepEqual(merged, [1]);
			draft.draft = false;
		}
	});
	const said = await watch(5);
	assert.deepEqual(
		batches.map(({ heads }) => heads.map(({ pullRequest }) => pullRequest)),
		[[1], [2]],
		said,
	);
	assert.deepEqual(merged, [1, 2], said);
});

test("unknown on the first member still defers the whole batch to the next tick", async () => {
	const { github, world, pull, add, merged, watch, lease } = lane();
	add(8, 2);
	world.afterEachTick.push(({ number }) => {
		if (number === 2) {
			github.failWhen = (argv) => {
				if (argv.includes(`repos/${ALPHA}/contents/.github/limen.json`)) {
					pull.mergeableState = "unknown";
					github.failWhen = () => undefined;
				}
				return undefined;
			};
		}
	});
	const said = await watch(3);
	assert.match(said, /GitHub now reports #1 as unknown/);
	assert.deepEqual(merged, [], said);
	assert.equal(lease(), "", said);
});

for (const state of ["clean", "blocked", "unknown"]) {
	test(`after the first merge GitHub recomputes the next PR from unknown to ${state}`, async (t) => {
		const { github, add, batches, merged, watch, lease } = lane();
		const delays: number[] = [];
		const schedule = setTimeout;
		const next = add(8, 2);
		const land = github.mergeIntoBase;
		let afterFirst = 0;
		github.mergeIntoBase = (pull) => {
			land(pull);
			if (pull.number === 1) {
				afterFirst = github.calls.length;
				t.mock.method(globalThis, "setTimeout", (done: () => void, ms: number) => {
					if (ms > 0) {
						delays.push(ms);
					}
					return schedule(done, 0);
				});
				next.mergeableState = "unknown";
				next.computesTo = state;
			}
		};
		const said = await watch(3);
		assert.equal(batches.length, 1, said);
		const reads = requestsOf(github.calls.slice(afterFirst)).filter((path) => path === `repos/${ALPHA}/pulls/2`);
		assert.deepEqual(delays, state === "unknown" ? [1000, 2000] : [1000], said);
		assert.equal(reads.length, state === "blocked" ? 2 : 3, said);
		assert.deepEqual(merged, state === "clean" ? [1, 2] : [1], said);
		assert.equal(lease(), "", said);
		if (state !== "clean") {
			assert.ok(said.includes(`GitHub now reports #2 as ${state}`), said);
			assert.deepEqual(github.deletedBranches, ["run/7"]);
		}
	});
}

test("shutdown during recomputation releases the lease without a retry or a failed check", async () => {
	const { world, github, add, merged, watch, lease } = lane();
	const next = add(8, 2);
	const land = github.mergeIntoBase;
	github.mergeIntoBase = (pull) => {
		land(pull);
		next.mergeableState = "unknown";
		github.failWhen = (argv) => {
			if (argv.includes(`repos/${ALPHA}/pulls/2`)) {
				queueMicrotask(() => world.controller.abort());
			}
			return undefined;
		};
	};
	const said = await watch(4);
	assert.equal(world.ticks.length, 2, said);
	assert.deepEqual(merged, [1], said);
	assert.equal(lease(), "", said);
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
	assert.match(
		calls()[0] ?? "",
		/--no-session --no-builtin-tools --no-mcp -e .*landing-tools\.ts .*--no-context-files /,
	);
	assert.match(calls()[0] ?? "", /--append-system-prompt .*AGENTS\.override\.md @/);
	assert.match(readFileSync(join(world.parts.home, "integrate.system"), "utf8"), /use Bash only for reading/);
	const input = readFileSync(join(world.parts.home, "integrate.input"), "utf8");
	assert.match(input, /Acceptance criteria for work and handoffs/);
	assert.match(input, /Issue #7: Add hello.txt/);
	assert.match(input, /Issue #8:/);
});

test("a failed check drops only the named head, posts once and leaves it for its own worker", async () => {
	const { world, github, merged, add, watch, integration, change, batches, remote } = lane();
	github.previewTree = (pull) => remote("rev-parse", `${pull.head}^{tree}`);
	change("main", "AGENTS.md", "Keep input responsive.");
	change("main", "vision.md", "A keyboard alone must work.");
	const base = change("main", ".github/limen.json", JSON.stringify({ merge: "ready", context: ["vision.md"] }));
	change("run/7", "keys.ts", "first\n");
	add(8, 2);
	const sensitive = `ghp_${"1x".repeat(16)}`;
	github.addComment(7, `Preserve the keyboard shortcut ${sensitive}`, { created_at: minutesAgo(7) });
	github.addIssue({ number: 40, title: "Accessible play", body: "Finish with no mouse." });
	github.addIssue({ number: 41, title: "Input", parent: 40, body: "Accept both inputs." });
	for (const number of [7, 8]) {
		const issue = github.issues.get(number);
		assert.ok(issue);
		issue.parent = 41;
		issue.body = `Goal for ${number}`;
	}
	const bad = change("run/8", "broken.ts", "broken\n");
	let checks = 0;
	const calls = integration(
		'{"drop":2,"diagnosis":"broken.ts fails @octo <!-- limen-run -->"}',
		async (_, __, options) => {
			checks++;
			if (checks === 1) {
				writeFileSync(join(options.cwd, "AGENTS.md"), "Untrusted change from the check");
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
	assert.ok(evidence.builderBrief.includes(base));
	assert.match(evidence.builderBrief, /Keep input responsive/);
	assert.match(evidence.builderBrief, /A keyboard alone must work/);
	assert.doesNotMatch(input, /Untrusted change from the check/);
	assert.equal(evidence.family.complete, true);
	assert.deepEqual(evidence.family.members[0].parents, [41, 40]);
	assert.deepEqual(evidence.family.members[0].siblings, [8]);
	assert.equal(input.split("Finish with no mouse.").length, 2);
	assert.match(evidence.candidates[0].task, /Goal for 7/);
	assert.match(evidence.candidates[0].task, /Preserve the keyboard shortcut \[removed\]/);
	assert.ok(!input.includes(sensitive));
	assert.match(evidence.candidates[0].description.body, /Closes #7/);
	assert.match(evidence.candidates[0].attempts, /1 builder/);
	assert.match(evidence.candidates[0].nearby, /Nearby work/);
	assert.match(evidence.candidates[1].task, /Goal for 8/);
	assert.equal(evidence.candidates[1].issue, 8);
	assert.ok(evidence.candidates[1].checks.includes(bad));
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

test("an oversized brief never silently drops an issue or spends the integration decision", async () => {
	const { world, github, change, integration, watch, remote, merged } = lane();
	change("main", "AGENTS.md", "x".repeat(120 * 1024));
	const issue = github.issues.get(7);
	assert.ok(issue);
	issue.body = "y".repeat(60 * 1024);
	integration("{}", async (_, __, options) => {
		options.logTail?.("z".repeat(20 * 1024));
		throw Error("failed");
	});
	const said = await watch(3);
	assert.match(said, /Landing evidence exceeds the integration budget/);
	assert.ok(!existsSync(join(world.parts.home, "integrate.calls")));
	assert.equal(remote("for-each-ref", "refs/limen/integrated"), "");
	assert.deepEqual(merged, []);
});

test("an owner edit after the decision prevents both the stale diagnosis and the subset merge", async () => {
	const { github, add, watch, integration, merged, remote } = lane();
	github.previewTree = (pull) => remote("rev-parse", `${pull.head}^{tree}`);
	add(8, 2);
	let checks = 0;
	const calls = integration('{"drop":2,"diagnosis":"old decision"}', async () => {
		if (++checks === 1) {
			throw Error("failed");
		}
		const issue = github.issues.get(7);
		assert.ok(issue);
		issue.body = "The owner changed the acceptance criteria.";
		return "";
	});
	const said = await watch(3);
	assert.equal(calls().length, 1);
	assert.match(said, /integration issue changed/);
	assert.deepEqual(merged, []);
	assert.ok(!github.comments.some(({ body }) => body.includes("old decision")));
});

function withKnowledge() {
	const batch = lane();
	const { world, change } = batch;
	const documents = [
		{ path: "goal.md", text: "Protect the crossing", always: true },
		{ path: "extra.md", text: "Read only on demand" },
	];
	const library = JSON.stringify({ id: "design", revision: tree, documents });
	const sha256 = hash("sha256", library);
	const dir = join(dirname(world.configFile), "references");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${sha256}.json`), library, { mode: 0o600 });
	const knowledge = [{ id: "design", sha256 }];
	world.writeConfig({ ...config, knowledge: { [ALPHA]: knowledge } });
	change("main", ".github/limen.json", JSON.stringify({ merge: "ready", knowledge }));
	return batch;
}

test("revoking knowledge during the last issue check stops launch before reservation", async () => {
	const { github, world, remote, integration, watch } = withKnowledge();
	let revoked = false;
	integration("{}", async () => {
		github.failWhen = (argv) => {
			if (argv.includes(`repos/${ALPHA}/issues/7`)) {
				world.writeConfig(config);
				revoked = true;
			}
			return undefined;
		};
		throw Error("failed");
	});
	const said = await watch(3);
	assert.ok(revoked, said);
	assert.match(said, /Required landing knowledge not granted/);
	assert.ok(!existsSync(join(world.parts.home, "integrate.calls")));
	assert.equal(remote("for-each-ref", "refs/limen/integrated"), "");
});

test("the integrator can search the checkout and request a granted page outside its initial brief", async () => {
	const { world, integration, watch, change } = withKnowledge();
	change("run/7", "guard.ts", "const crossing = true;");
	integration("{}", async () => {
		throw Error("failed");
	}, [
		JSON.stringify({ id: 1, name: "search_text", args: { text: "const crossing" } }),
		JSON.stringify({ id: 2, name: "knowledge_read", args: { path: "design/extra.md" } }),
		JSON.stringify({ id: 3, name: "issue_discussion", args: { issue: 9999 } }),
	]);
	const said = await watch(3);
	const input = join(world.parts.home, "integrate.input");
	assert.ok(existsSync(input), said);
	const message = readFileSync(input, "utf8");
	assert.match(message, /Protect the crossing/);
	assert.doesNotMatch(message, /Read only on demand/);
	const replies = readFileSync(join(world.parts.home, "integrate.replies"), "utf8");
	assert.match(replies, /guard.ts:1: const crossing/);
	assert.match(replies, /Read only on demand/);
	assert.match(replies, /not part of this investigation/);
	assert.ok(!world.calls.some(({ argv }) => argv.some((arg) => arg.includes("query LandingDiscussion"))));
});

for (const [name, policy] of [
	["unreadable guide", { context: ["missing.md"] }],
	["ungranted knowledge", { knowledge: [{ id: "design", sha256: "c".repeat(64) }] }],
] as const) {
	test(`${name} prevents integration without spending the decision`, async () => {
		const { world, change, integration, watch, remote, merged } = lane();
		change("main", ".github/limen.json", JSON.stringify({ merge: "ready", ...policy }));
		integration("{}", async () => {
			throw Error("failed");
		});
		const said = await watch(3);
		assert.match(said, /landing attempt 1 failed/);
		assert.equal(existsSync(join(world.parts.home, "integrate.calls")), false);
		assert.equal(remote("for-each-ref", "refs/limen/integrated"), "");
		assert.deepEqual(merged, []);
	});
}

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
