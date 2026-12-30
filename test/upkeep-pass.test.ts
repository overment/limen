import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type PassRequest, startPassInItsOwnProcess } from "../host/upkeep-process.ts";
import { REPOSITORY, WRITER } from "./lesson-github.ts";
import { lessonWorld } from "./lesson-world.ts";
import { gitIn } from "./project-repository.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const SINCE = "2026-01-01T00:00:00.000Z";
const PROGRAM_THAT_ANSWERS_AS_GH = `
import { readFileSync } from "node:fs";
if (process.env.GH_TOKEN !== "fake") {
	console.error("the pass got no token");
	process.exit(1);
}
const answers = JSON.parse(readFileSync(new URL("answers.json", import.meta.url), "utf8"));
const answer = answers[process.argv.at(-1)];
if (answer === undefined || process.argv.includes("--method")) {
	console.error("no answer for " + process.argv.slice(2).join(" "));
	process.exit(1);
}
console.log(JSON.stringify(answer));
`;

const HELPER_OF_GITHUB = "credential.https://github.com.helper";

function gitThatNotesItsLogin(bin: string, notes: string): void {
	const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const note = `'${git}' config --get-all ${HELPER_OF_GITHUB} | tail -1 >> '${notes}'`;
	writeFileSync(join(bin, "git"), `#!/bin/sh\n${note}\nexec '${git}' "$@"\n`);
	chmodSync(join(bin, "git"), 0o755);
}

function requestFor(world: ReturnType<typeof lessonWorld>): PassRequest {
	const bin = tempFolderOfATest("upkeep-bin-");
	const repository = `repos/${REPOSITORY}`;
	const answers = {
		[`${repository}/issues/comments?per_page=100&since=${encodeURIComponent(SINCE)}`]: world.answerOf(
			`${repository}/issues/comments?per_page=100`,
		),
		[repository]: { default_branch: "main" },
		[`${repository}/git/ref/heads/main`]: {
			ref: "refs/heads/main",
			object: { type: "commit", sha: gitIn(world.folder, "rev-parse", "main") },
		},
	};
	for (const path of [
		"issues?labels=knowledge-maintenance&state=all&per_page=100",
		"pulls?state=all&per_page=100&head=octo:run/7",
	]) {
		Object.assign(answers, { [`${repository}/${path}`]: world.answerOf(`${repository}/${path}`) });
	}
	writeFileSync(join(bin, "answers.json"), JSON.stringify(answers));
	writeFileSync(join(bin, "answer.mjs"), PROGRAM_THAT_ANSWERS_AS_GH);
	writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, "answer.mjs")}' "$@"\n`);
	chmodSync(join(bin, "gh"), 0o755);
	const copies = tempFolderOfATest("upkeep-copies-");
	return {
		repository: REPOSITORY,
		markAuthor: WRITER,
		folder: join(copies, "ferry.git.upkeep"),
		localCopy: join(copies, "ferry.git"),
		cloneUrl: world.folder,
		since: SINCE,
		environment: { PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: "fake" },
	};
}

test(
	"a pass runs in its own process with the token of the builder App: it clones the project once, reads GitHub and prints the drafts; the next pass uses the same clone",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = lessonWorld();
		const landed = world.mergeTask(7, { "src/boarding.ts": "export const boarding = 'list';\n" });
		const run = world.publish({ ...landed, proposal: "docs/promise.md still asks for a dialog." });
		gitIn(world.folder, "update-ref", "refs/pull/107/head", landed.head);
		const request = requestFor(world);
		const { signal } = new AbortController();
		const [draft, ...more] = JSON.parse(await startPassInItsOwnProcess(request, signal));
		assert.deepEqual([draft.topic, draft.runs, more], ["main guides", [run], []]);
		assert.ok(existsSync(join(request.folder, ".git")));
		const clonedAt = gitIn(request.folder, "rev-parse", "HEAD");
		const current = world.change({ "docs/promise.md": "# Promise\n\nNo dialog.\n" }, "Say it");
		const [again] = JSON.parse(await startPassInItsOwnProcess(requestAt(request, world), signal));
		assert.equal(again.readAt, current);
		assert.equal(gitIn(request.folder, "rev-parse", "HEAD"), clonedAt);
	},
);

const requestAt = (request: PassRequest, world: ReturnType<typeof lessonWorld>): PassRequest => ({
	...requestFor(world),
	folder: request.folder,
	localCopy: request.localCopy,
});

test(
	"a pass that GitHub refuses fails with its reason, and a watch that stops ends a pass that runs",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const request = requestFor(lessonWorld());
		const { signal } = new AbortController();
		const noToken = { ...request, environment: { ...request.environment, GH_TOKEN: "" } };
		await assert.rejects(startPassInItsOwnProcess(noToken, signal), /exit code 1: .*the pass got no token/);
		const stop = new AbortController();
		const stopped = startPassInItsOwnProcess(request, stop.signal);
		stop.abort();
		await assert.rejects(stopped, /abort/i);
	},
);

test(
	"each Git command of a pass logs in with the token of the builder App, so it never asks the keychain of the machine",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const request = requestFor(lessonWorld());
		const bin = tempFolderOfATest("upkeep-git-");
		const notes = join(bin, "logins.txt");
		gitThatNotesItsLogin(bin, notes);
		const environment = { ...request.environment, PATH: `${bin}:${request.environment.PATH}` };
		await startPassInItsOwnProcess({ ...request, environment }, new AbortController().signal);
		const logins = new Set(readFileSync(notes, "utf8").split("\n").filter(Boolean));
		assert.equal(logins.size, 1);
		assert.match([...logins].join(), /password=\$GH_TOKEN/);
	},
);
