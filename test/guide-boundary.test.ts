import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Role } from "../extension/roles.ts";
import { commitFiles, type FilesOfATest, gitIn, repositoryWith } from "./project-repository.ts";
import { IDENTITY } from "./repository-templates.ts";
import { runOnRealFilesAndGit } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const RULE = ".github/limen.json";
const FILES: FilesOfATest = {
	[RULE]: '{ "context": ["docs/promise.md", "rules.txt"] }\n',
	"AGENTS.md": "# Ferry\n",
	"docs/promise.md": "# Promise\n",
	"docs/tides.md": "# Tides\n",
	"rules.txt": "One rule.\n",
	"src/tides.ts": "export const tides = 1;\n",
};
const GUIDES_OF_EVERY_RUN = ["AGENTS.md", "docs/promise.md", "rules.txt"];

type Work = {
	readonly role: Role;
	readonly beforeTheRun?: FilesOfATest;
	readonly onTheBaseMeanwhile?: FilesOfATest;
	readonly inTheRun: (folder: string) => void;
	readonly handoff?: object;
};

async function finishAfter({ role, beforeTheRun, onTheBaseMeanwhile, inTheRun, handoff = {} }: Work) {
	const { folder } = repositoryWith(FILES);
	gitIn(folder, "switch", "-qc", "run/7");
	const start = beforeTheRun ? commitFiles(folder, beforeTheRun, "Before") : gitIn(folder, "rev-parse", "HEAD");
	gitIn(folder, "switch", "-q", "main");
	const base = onTheBaseMeanwhile
		? commitFiles(folder, onTheBaseMeanwhile, "Meanwhile")
		: gitIn(folder, "rev-parse", "HEAD");
	gitIn(folder, "switch", "-q", "run/7");
	const recordDir = tempFolderOfATest("limen-boundary-");
	const boundary = { branch: "run/7", base, start, ruleFile: RULE, guidesOfEveryRun: GUIDES_OF_EVERY_RUN };
	writeFileSync(join(recordDir, "boundary.json"), JSON.stringify(boundary));
	const run = runOnRealFilesAndGit({ role, code: folder, recordDir });
	inTheRun(folder);
	const says = await run.call("finish", { outcome: "ready", summary: "Done.", ...handoff });
	return { says, run, folder, start };
}

const REFLECTS = /^Before you finish/;
const change = (path: string, text: string) => (folder: string) => {
	commitFiles(folder, { [path]: text }, `Change ${path}`);
};

const ASKS_ONCE =
	/^finish did not end the run\. A run with the role maintainer changes the guides and project skills, and/;
const REFUSES_THE_GUIDES_ALONE = /^finish did not end the run\..* this branch changes nothing else:$/m;
const movesTheTidesAndCorrectsTheirName = (folder: string) => {
	const files = {
		"docs/tides.md": null,
		"docs/sea/tides.md": "# Tides\n",
		"AGENTS.md": "# Ferry\nSee docs/sea/tides.md.\n",
	};
	commitFiles(folder, files, "Move the tides");
};

test("in a project with a maintainer, a builder whose branch changes only guides that every run loads never hands them off: each refusal names the file, the commit to go back to and who changes it", async () => {
	for (const path of GUIDES_OF_EVERY_RUN) {
		for (const outcome of ["ready", "ready-fast", "continue"]) {
			const handoff = { outcome, summary: "Done." };
			const { says, run, start } = await finishAfter({ role: "builder", inTheRun: change(path, "New.\n"), handoff });
			assert.match(says, REFUSES_THE_GUIDES_ALONE);
			assert.ok(says.split("\n").includes(path), says);
			assert.ok(says.includes(start) && says.includes("role maintainer"), says);
			assert.equal(await run.call("finish", handoff), says);
			assert.equal(existsSync(join(run.dir, "result.json")), false);
		}
	}
});

test("a builder that moved a file corrects its name in a guide that every run loads: finish asks once, names the guide, and then takes the handoff", async () => {
	const { says, run, start } = await finishAfter({ role: "builder", inTheRun: movesTheTidesAndCorrectsTheirName });
	assert.match(says, ASKS_ONCE);
	assert.ok(says.split("\n").includes("AGENTS.md") && says.includes(start), says);
	assert.match(
		says,
		/\nKeep only a correction that your own change makes necessary: .* It asks this once for each guide\.$/,
	);
	const handoff = { outcome: "ready", summary: "Moved the tides. AGENTS.md names the new path." };
	await run.reflect(handoff);
	assert.equal(await run.call("finish", handoff), "done");
	assert.match(
		readFileSync(join(run.dir, "log"), "utf8"),
		/finish refused: .* finish asks once if its own change needs that/,
	);
});

test("the guide boundary covers new project skills and their supporting files, not a sibling folder", async () => {
	const skill = ".agents/skills/tides/SKILL.md";
	const support = ".agents/skills/tides/data.txt";
	const inTheRun = (folder: string) => {
		commitFiles(folder, { [skill]: "Tides", [support]: "High" });
	};
	const { says } = await finishAfter({ role: "builder", inTheRun });
	assert.match(says, REFUSES_THE_GUIDES_ALONE);
	assert.ok(says.includes(skill) && says.includes(support));
	assert.match((await finishAfter({ role: "maintainer", inTheRun })).says, REFLECTS);
	const correction = await finishAfter({ role: "builder", beforeTheRun: { ".agents/skills-old/a": "a" }, inTheRun });
	assert.match(correction.says, ASKS_ONCE);
});

test("finish asks about each guide on its own: one that the builder changed after the first question gets its own", async () => {
	const { says, run, folder } = await finishAfter({ role: "builder", inTheRun: movesTheTidesAndCorrectsTheirName });
	assert.ok(!says.split("\n").includes("rules.txt"), says);
	commitFiles(folder, { "rules.txt": "Two rules.\n" }, "A second guide");
	const again = await run.call("finish", { outcome: "ready", summary: "Done." });
	assert.match(again, ASKS_ONCE);
	assert.deepEqual([again.split("\n").includes("rules.txt"), again.split("\n").includes("AGENTS.md")], [true, false]);
});

test("a run that repairs the branch may correct a guide that an earlier run on it made wrong", async () => {
	const beforeTheRun = { "docs/tides.md": null, "docs/sea/tides.md": "# Tides\n" };
	const inTheRun = change("AGENTS.md", "# Ferry\nSee docs/sea/tides.md.\n");
	const { says, run } = await finishAfter({ role: "builder", beforeTheRun, inTheRun });
	assert.match(says, ASKS_ONCE);
	assert.match(await run.call("finish", { outcome: "ready", summary: "Done." }), REFLECTS);
});

test("a builder may change code, another guide and the rule file, and it may always end blocked", async () => {
	for (const path of ["src/tides.ts", "docs/tides.md", RULE]) {
		assert.match((await finishAfter({ role: "builder", inTheRun: change(path, "{}\n") })).says, REFLECTS, path);
	}
	const blocked = {
		role: "builder",
		inTheRun: change("AGENTS.md", "New.\n"),
		handoff: { outcome: "blocked" },
	} as const;
	assert.match((await finishAfter(blocked)).says, REFLECTS);
});

test("a builder that deletes or renames a guide that every run loads is refused as well", async () => {
	const deleted = (folder: string) => {
		gitIn(folder, "rm", "-q", "AGENTS.md");
		gitIn(folder, ...IDENTITY, "commit", "-qm", "Delete it");
	};
	const renamed = (folder: string) => {
		gitIn(folder, "mv", "docs/promise.md", "docs/promises.md");
		gitIn(folder, ...IDENTITY, "commit", "-qm", "Rename it");
	};
	assert.match((await finishAfter({ role: "builder", inTheRun: deleted })).says, /\nAGENTS\.md\n/);
	assert.match((await finishAfter({ role: "builder", inTheRun: renamed })).says, /\ndocs\/promise\.md\n/);
});

test("after the refusal a builder puts the guide back and hands off the rest of its work", async () => {
	const inTheRun = (folder: string) => {
		commitFiles(folder, { "AGENTS.md": "New.\n", "src/tides.ts": "export const tides = 2;\n" }, "Both");
	};
	const { run, folder, start } = await finishAfter({ role: "builder", inTheRun });
	gitIn(folder, "checkout", start, "--", "AGENTS.md");
	gitIn(folder, ...IDENTITY, "commit", "-qm", "Put the guide back");
	const handoff = { outcome: "ready", summary: "Tides are two." };
	await run.reflect(handoff);
	assert.equal(await run.call("finish", handoff), "done");
	assert.match(readFileSync(join(run.dir, "log"), "utf8"), /finish refused: the run changed a protected guide/);
});

test("a maintainer changes each guide that every run loads and any other guide, and nothing else that is protected and no code", async () => {
	for (const path of [...GUIDES_OF_EVERY_RUN, "docs/tides.md", "docs/new.md"]) {
		assert.match((await finishAfter({ role: "maintainer", inTheRun: change(path, "New.\n") })).says, REFLECTS, path);
	}
	for (const path of [RULE, "src/tides.ts", ".github/workflows/check.yml"]) {
		const { says, run } = await finishAfter({ role: "maintainer", inTheRun: change(path, "{}\n") });
		assert.match(says, /^finish did not end the run\. A maintainer changes guides and nothing else/);
		assert.ok(says.split("\n").includes(path), says);
		assert.equal(await run.call("finish", { outcome: "ready", summary: "Done." }), says);
	}
});

test("what a person or an earlier run left on the branch, and what a merge of the base brings, is not a change of this run", async () => {
	const ownerEdit = { "AGENTS.md": "The owner wrote this on the branch.\n" };
	const inTheRun = change("src/tides.ts", "export const tides = 3;\n");
	assert.match((await finishAfter({ role: "builder", beforeTheRun: ownerEdit, inTheRun })).says, REFLECTS);
	const mergesTheBase = (folder: string) => {
		gitIn(folder, ...IDENTITY, "merge", "-q", "--no-edit", "main");
	};
	const merge = { role: "builder", onTheBaseMeanwhile: ownerEdit, inTheRun: mergesTheBase } as const;
	assert.match((await finishAfter({ ...merge, beforeTheRun: { "src/new.ts": "export {};\n" } })).says, REFLECTS);
});

test("a run with no boundary, such as a builder in a project with no maintainer, hands off a guide that every run loads", async () => {
	const { folder } = repositoryWith(FILES);
	const run = runOnRealFilesAndGit({ role: "builder", code: folder });
	commitFiles(folder, { "AGENTS.md": "New.\n" });
	assert.match(await run.call("finish", { outcome: "ready", summary: "Done." }), REFLECTS);
});

test("a boundary that cannot be read stops the start, and a branch that Git cannot compare is no pass", async () => {
	const recordDir = tempFolderOfATest("limen-boundary-");
	writeFileSync(join(recordDir, "boundary.json"), "{}");
	assert.throws(() => runOnRealFilesAndGit({ recordDir }), /does not hold the guides that this run may change/);
	const lost = { role: "builder", inTheRun: (folder: string) => gitIn(folder, "branch", "-qm", "elsewhere") } as const;
	assert.match((await finishAfter(lost)).says, /Git could not compare run\/7/);
});

test("a repair run that merges the base of its start and keeps the guide as the owner wrote it on the branch hands it off", async () => {
	const { folder, commit } = repositoryWith(FILES);
	const base = commitFiles(folder, { "AGENTS.md": "# Ferry of the base\n" }, "On the base");
	gitIn(folder, "switch", "-qc", "run/7", commit);
	const start = commitFiles(folder, { "AGENTS.md": "# Ferry of the owner\n" }, "The owner on the branch");
	for (const role of ["builder", "maintainer"] as const) {
		const recordDir = tempFolderOfATest("limen-boundary-");
		const guidesOfEveryRun = role === "builder" ? GUIDES_OF_EVERY_RUN : ["rules.txt"];
		const ruleFile = role === "builder" ? RULE : "AGENTS.md";
		const boundary = { branch: "run/7", base, start, ruleFile, guidesOfEveryRun };
		writeFileSync(join(recordDir, "boundary.json"), JSON.stringify(boundary));
		gitIn(folder, "reset", "-q", "--hard", start);
		gitIn(folder, ...IDENTITY, "merge", "-q", "--no-edit", "-X", "ours", base);
		const run = runOnRealFilesAndGit({ role, code: folder, recordDir });
		assert.match(await run.call("finish", { outcome: "ready", summary: "Done." }), REFLECTS, role);
	}
});

type NewerBases = {
	readonly role?: Role;
	readonly fetched?: (commits: readonly string[]) => readonly string[];
	readonly inTheRun: (folder: string, commits: readonly string[]) => void;
};

const NEW_PROMISE = { "docs/promise.md": "# A new promise\n" };
const NEWER_PROMISE = { "docs/promise.md": "# A newer promise\n", "src/tides.ts": "export const tides = 9;\n" };

async function finishAfterNewerBases({ role = "builder", fetched = (all) => all, inTheRun }: NewerBases) {
	const { folder, commit } = repositoryWith(FILES);
	const commits = [NEW_PROMISE, NEWER_PROMISE].map((files) => commitFiles(folder, files, "On the base"));
	gitIn(folder, "switch", "-qc", "run/7", commit);
	const recordDir = tempFolderOfATest("limen-boundary-");
	const texts = { branch: "run/7", base: commit, start: commit, ruleFile: RULE };
	writeFileSync(join(recordDir, "boundary.json"), JSON.stringify({ ...texts, guidesOfEveryRun: GUIDES_OF_EVERY_RUN }));
	const run = runOnRealFilesAndGit({ role, code: folder, recordDir });
	writeFileSync(join(recordDir, "fetched-bases.json"), JSON.stringify(fetched(commits)));
	inTheRun(folder, commits);
	return { says: await run.call("finish", { outcome: "ready", summary: "Done." }), commits };
}

const mergesTheNewest = (folder: string, commits: readonly string[]) => {
	gitIn(folder, ...IDENTITY, "merge", "-q", "--no-ff", "--no-edit", commits[1] ?? "");
};

test("a run that merges a newer base, which the host fetched while it worked, or takes a guide from it, hands off the guide as it is there", async () => {
	const copiesTheGuide = (folder: string, commits: readonly string[]) => {
		gitIn(folder, "checkout", commits[0] ?? "", "--", "docs/promise.md");
		gitIn(folder, ...IDENTITY, "commit", "-qm", "As it is on the base");
	};
	for (const inTheRun of [mergesTheNewest, copiesTheGuide]) {
		assert.match((await finishAfterNewerBases({ inTheRun })).says, REFLECTS);
	}
	const role = "maintainer";
	const codeOfTheMerge = await finishAfterNewerBases({ role, inTheRun: mergesTheNewest });
	assert.match(codeOfTheMerge.says, REFLECTS, "the code that the merge brought is no change of the maintainer");
});

test("after a merge of a newer base, finish still names each guide with a text of the run and every commit that it can go back to", async () => {
	for (const path of ["docs/promise.md", "AGENTS.md"]) {
		const inTheRun = (folder: string, commits: readonly string[]) => {
			mergesTheNewest(folder, commits);
			change(path, "# My text\n")(folder);
		};
		const { says, commits } = await finishAfterNewerBases({ inTheRun });
		assert.match(says, ASKS_ONCE);
		assert.deepEqual(says.split("\n").slice(1, -1), [path]);
		assert.ok(
			commits.every((commit) => says.includes(commit)),
			says,
		);
	}
});

test("a base counts only when the record names it: a run that moves the references of its clone to its own commit is refused, and a record that names none gets the check against the base of the start", async () => {
	const forges = (folder: string) => {
		change("AGENTS.md", "Forged.\n")(folder);
		gitIn(folder, "update-ref", "refs/remotes/origin/main", "HEAD");
		gitIn(folder, "branch", "-qf", "main", "HEAD");
	};
	assert.match((await finishAfterNewerBases({ inTheRun: forges })).says, REFUSES_THE_GUIDES_ALONE);
	const { says } = await finishAfterNewerBases({ fetched: () => [], inTheRun: mergesTheNewest });
	assert.deepEqual(says.split("\n").slice(1, -1), ["docs/promise.md"]);
});
