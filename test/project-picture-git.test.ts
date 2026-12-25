import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pollRepository } from "../github/poll.ts";
import type { Exec } from "../host/exec.ts";
import { readProjectPicture } from "../host/project-snapshot.ts";
import { gitHubWith, issue, isTitleRead, pullRequest, R, titleChecks } from "./poll-world.ts";
import { issues, now } from "./project-picture-example.ts";
import { disposableCheckout, projectRead } from "./project-picture-git.ts";
import { gitIn } from "./project-repository.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const world = disposableCheckout(tempFolderOfATest("project-picture-"));
const { scope } = world;
const access = () => ({ ...scope });
const clock = () => now;
const unavailable = "Unavailable: no confirmed project snapshot.";
type Example = ReturnType<typeof projectRead>["input"];

test("readProjectPicture compares exact published commits, never the dirty checkout or another poll", () => {
	const { input, calls } = projectRead(world);
	writeFileSync(join(scope.code, "second"), "not committed");
	const { picture, pictureBytes, gitBytes, gitReads, accessChecks } = readProjectPicture(input, access, clock);
	assert.match(picture, /Declared: #7 depends on #2/);
	assert.match(picture, /#2 blocked \(needs-owner\).*overlap unknown/);
	assert.match(picture, /Inferred: #3 has 1 shared path/);
	assert.ok(picture.includes(scope.head));
	assert.doesNotMatch(picture, /private|second/);
	assert.equal(pictureBytes, Buffer.byteLength(picture));
	assert.ok(gitBytes > 0);
	assert.equal(gitReads, 10);
	assert.equal(accessChecks, 2);
	assert.equal(calls.length, 1);
	assert.equal(gitIn(scope.code, "status", "--porcelain"), "?? second");
});

test("only an absent current branch permits the base fallback, not an indirect or dangling run ref", () => {
	const { input } = projectRead(world);
	const pin = { ...scope, head: scope.base };
	const code = pin.code;
	const ref = "refs/remotes/origin/run/7";
	const snapshot = () => readProjectPicture({ ...input, scope: pin }, () => pin, clock).picture;
	gitIn(code, "switch", "-q", "--detach", scope.base);
	try {
		gitIn(code, "update-ref", "-d", ref);
		assert.notEqual(snapshot(), unavailable);
		for (const name of ["run/3", "run/999"]) {
			gitIn(code, "symbolic-ref", ref, `refs/remotes/origin/${name}`);
			assert.equal(snapshot(), unavailable);
		}
	} finally {
		gitIn(code, "update-ref", "--no-deref", ref, scope.head);
		gitIn(code, "switch", "-q", "run/7");
	}
});

test("a non-shallow blob-filtered local clone cannot supply a project picture", () => {
	const { input } = projectRead(world);
	const root = tempFolderOfATest("picture-partial-");
	const code = join(root, "partial");
	gitIn(
		root,
		"clone",
		"--upload-pack=git -c uploadpack.allowFilter=true upload-pack",
		"-q",
		"--no-local",
		"--no-checkout",
		"--filter=blob:none",
		"-b",
		"run/7",
		scope.cloneUrl,
		code,
	);
	assert.equal(gitIn(code, "rev-parse", "--is-shallow-repository"), "false");
	assert.match(gitIn(code, "rev-list", "--objects", "--all", "--missing=print"), /^\?[a-f0-9]{40}$/m);
	const partial = { ...scope, code };
	const result = readProjectPicture({ ...input, scope: partial }, () => partial, clock);
	assert.equal(result.picture, unavailable);
});

test("a partial clone marker or failed local configuration recheck invalidates the first rendering", () => {
	const { input } = projectRead(world);
	for (const answer of [
		{ status: 0, stdout: Buffer.from("extensions.partialclone\n").toString("base64"), stderr: "" },
		{ status: 1, stdout: "", stderr: "private error" },
		{ status: 2, stdout: "", stderr: "" },
	]) {
		let checks = 0;
		const git: Exec = (call) => {
			if (call.argv.includes("config") && ++checks === 2) {
				return answer;
			}
			return input.git(call);
		};
		assert.equal(readProjectPicture({ ...input, git }, access, clock).picture, unavailable);
		assert.equal(checks, 2);
	}
});

test("no admission, wrong repository or expired evidence costs no Git or title proof and exposes nothing", () => {
	const { input } = projectRead(world);
	let proofs = 0;
	input.work.poll = {
		...input.work.poll,
		forRun: () => {
			proofs++;
			return undefined;
		},
	};
	for (const check of [
		() => undefined,
		() => {
			throw Error("private");
		},
		() => ({ ...scope, repositoryId: 1 }),
		() => ({ ...scope, current: 3 }),
		() => ({ ...scope, code: scope.cloneUrl }),
	]) {
		const result = readProjectPicture(input, check, clock);
		assert.equal(result.picture, unavailable);
		assert.equal(result.gitReads, 0);
	}
	for (const time of [now - 1, now + 60_001]) {
		assert.equal(readProjectPicture(input, access, () => time).gitReads, 0);
	}
	assert.equal(proofs, 0);
});

test("revocation, replacement and a failing access recheck discard even previously permitted titles", () => {
	for (const after of [
		() => undefined,
		() => ({ ...scope, revision: "grant-2" }),
		() => {
			throw Error("private");
		},
	]) {
		const { input } = projectRead(world);
		let checks = 0;
		const result = readProjectPicture(input, () => (++checks === 1 ? scope : after()), clock);
		assert.equal(checks, 2);
		assert.equal(result.picture, unavailable);
		assert.doesNotMatch(JSON.stringify(result), /private|policy|drafts|octo/);
	}
});

test("a mutable grant, changed locks, hidden dependencies and branch contradictions cannot outlive capture", () => {
	for (const change of [
		({ scope }: Example) => {
			scope.revision = "new";
		},
		({ work }: Example) => work.locks.bad.set(2, { issue: 2, reason: "private" }),
		({ dependencies }: Example) => dependencies.edges.pop(),
		({ host }: Example) => host.branchesToConfirm.add(23),
		({ work }: Example) => {
			work.headContradicted = () => true;
		},
	]) {
		const { input } = projectRead(world);
		let checks = 0;
		const check = () => {
			if (++checks === 2) {
				change(input);
			}
			return input.scope;
		};
		assert.equal(readProjectPicture(input, check, clock).picture, unavailable);
	}
});

test("no access to a different clone, default branch, base, HEAD or poll", () => {
	const { input } = projectRead(world);
	for (const different of [
		{ head: scope.base },
		{ base: scope.head },
		{ cloneUrl: scope.code },
		{ defaultBranch: "run/3" },
		{ repository: "elsewhere/demo" },
		{ repositoryId: 42 },
		{ observedAt: now - 1 },
		{ revision: "" },
	]) {
		const wrong = { ...input, scope: { ...scope, ...different } };
		assert.equal(readProjectPicture(wrong, () => wrong.scope, clock).picture, unavailable);
	}
	input.work.poll = pollRepository(gitHubWith(issues, world.pulls).gh, "elsewhere/demo");
	assert.equal(readProjectPicture(input, access, clock).picture, unavailable);
});

test("an incomplete or invalid path read never proves disjointness; missing declarations are not empty", () => {
	const { input } = projectRead(world);
	for (const output of [undefined, Buffer.from("truncated"), Buffer.from([255, 0]), Buffer.from("x\0".repeat(257))]) {
		const git: Exec = (call) => {
			if (!call.argv.includes("diff")) {
				return input.git(call);
			}
			if (!output) {
				throw Error("private");
			}
			return { status: 0, stdout: output.toString("base64"), stderr: "" };
		};
		const { picture } = readProjectPicture({ ...input, git, dependencies: undefined }, access, clock);
		assert.match(picture, /Declared: unavailable/);
		assert.match(picture, /Inferred: unavailable/);
		assert.doesNotMatch(picture, /private|shared paths/);
	}
});

test("a moving origin ref or HEAD during capture invalidates both renderings", () => {
	for (const ref of ["refs/remotes/origin/run/3", "HEAD"]) {
		const { input } = projectRead(world);
		const before = gitIn(scope.code, "rev-parse", ref);
		let changed = false;
		const git: Exec = (call) => {
			const answer = input.git(call);
			if (!changed && call.argv.includes("diff")) {
				gitIn(scope.code, "update-ref", ref, scope.base);
				changed = true;
			}
			return answer;
		};
		try {
			assert.equal(readProjectPicture({ ...input, git }, access, clock).picture, unavailable);
			assert.equal(changed, true);
		} finally {
			gitIn(scope.code, "update-ref", ref, before);
		}
	}
});

test("the clock cannot go backwards during Git acquisition even when the poll still appears fresh", () => {
	const { input } = projectRead(world);
	let first = true;
	const time = () => {
		const value = first ? now + 1 : now;
		first = false;
		return value;
	};
	assert.equal(readProjectPicture(input, access, time).picture, unavailable);
});

test("one private title proof per read, and a revoked writer gets facts alone on the next read", () => {
	const { input } = projectRead(world);
	const organization = { owner: { __typename: "Organization", id: "org" }, visibility: "PRIVATE" };
	let permission = "write";
	const poll = gitHubWith(issues, world.pulls, undefined, () => organization);
	const checks: string[] = [];
	const gh: Exec = (call) => {
		if (call.argv.includes("graphql") && !isTitleRead(call)) {
			return poll.gh(call);
		}
		checks.push(isTitleRead(call) ? "titles" : "access");
		return titleChecks(issues, { owner: permission }, organization)(call);
	};
	input.work.poll = pollRepository(gh, R);
	assert.match(readProjectPicture(input, access, clock).picture, /Choose a policy/);
	permission = "read";
	const result = readProjectPicture(input, access, clock);
	assert.doesNotMatch(JSON.stringify(result), /Choose a policy|Save drafts/);
	assert.match(result.picture, /blocked \(needs-owner\) \[title withheld: author has no write access\]/);
	assert.deepEqual(checks, ["titles", "access", "titles", "access"]);
	assert.equal(poll.calls.length, 1);
});

test("revoked proof held by the caller cannot survive the access recheck", () => {
	const { input } = projectRead(world);
	const proof = input.work.poll.forRun(R, "main", 7);
	assert.ok(proof);
	const ownerTitles = new Map(proof.ownerTitles);
	input.work.poll = { ...input.work.poll, forRun: () => ({ ...proof, ownerTitles }) };
	let checks = 0;
	const check = () => {
		if (++checks === 2) {
			ownerTitles.clear();
		}
		return scope;
	};
	assert.equal(readProjectPicture(input, check, clock).picture, unavailable);
});

test("losing access while Git rechecks the refs also discards the first render", () => {
	const { input } = projectRead(world);
	let listings = 0;
	const git: Exec = (call) => {
		if (call.argv.includes("for-each-ref")) {
			listings++;
		}
		return input.git(call);
	};
	const result = readProjectPicture({ ...input, git }, () => (listings < 2 ? scope : undefined), clock);
	assert.equal(result.picture, unavailable);
});

test("declared absence needs a complete list; a disputed branch costs no diff and cannot prove zero", () => {
	const { input } = projectRead(world);
	input.host.branchesToConfirm.add(23);
	const declarations = { ...input.dependencies, edges: [] };
	const complete = readProjectPicture({ ...input, dependencies: declarations }, access, clock);
	assert.match(complete.picture, /Declared: none observed/);
	assert.match(complete.picture, /#3 .*stale or unconfirmed tip.*overlap unknown/);
	assert.equal(complete.gitReads, 9);
	const edges = Array.from({ length: 513 }, () => [76543, 7, 2]);
	for (const invalid of [{ complete: false }, { edges }, { edges: [[123, 7, 3]] }, { edges: [[76543, 7, "secret"]] }]) {
		const dependencies = { ...declarations, ...invalid };
		const result = readProjectPicture({ ...input, dependencies }, access, clock);
		assert.match(result.picture, /Declared: unavailable/);
		assert.doesNotMatch(result.picture, /secret|depends on/);
	}
});

test("at most sixteen other inventories, and only a successful empty diff supplies zero", () => {
	const { input } = projectRead(world);
	const extra = Array.from({ length: 18 }, (_, i) => issue(i + 100));
	const pulls = extra.map(({ number }) =>
		pullRequest(number + 100, {
			headRefName: `run/${number}`,
			headRefOid: scope.base,
			headRef: { target: { oid: scope.base } },
		}),
	);
	const refs = extra.map(({ number }) => `create refs/remotes/origin/run/${number} ${scope.base}`);
	const created = input.git({ argv: ["update-ref", "--stdin"], cwd: scope.code, stdin: `${refs.join("\n")}\n` });
	assert.equal(created.status, 0);
	const github = gitHubWith([...issues, ...extra], [...world.pulls, ...pulls]);
	input.work.poll = pollRepository(github.gh, R);
	const commands: string[] = [];
	const git: Exec = (call) => {
		commands.push(call.argv[1] ?? "");
		assert.equal(call.environment?.GIT_ALLOW_PROTOCOL, "");
		assert.equal(call.environment?.GIT_NO_LAZY_FETCH, "1");
		return input.git(call);
	};
	const result = readProjectPicture({ ...input, git }, access, clock);
	assert.equal(result.gitReads, 25);
	assert.equal(commands.filter((command) => command === "diff").length, 17);
	assert.match(result.picture, /paths compared for 16\/20 issues/);
	assert.match(result.picture, /#117 has 0 shared paths/);
	assert.match(result.picture, /Omitted: [1-9]/);
	assert.ok(result.pictureBytes <= 3072);
});
