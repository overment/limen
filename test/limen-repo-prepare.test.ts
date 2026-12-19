import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { ROLES } from "../extension/roles.ts";
import { execOf } from "../host/exec.ts";
import { fixedPromptOfTheRun } from "../host/run-folder.ts";
import { instructionsText, repositoryText } from "../machine/repository-templates.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { commitFiles, repositoryWith } from "./project-repository.ts";
import { mergeTheOpenPullRequest, prepareWorld, writesToGitHub } from "./repo-prepare-world.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

const github = await fakeGitHubOfThisFile();

const POINTER = `${repositoryText("agents-pointer")}\n`;
const READING = repositoryText("reading");
const INITIALIZE = join(import.meta.dirname, "..", "docs", "initialize.md");

async function again(world: ReturnType<typeof prepareWorld>, args: readonly string[]) {
	const script = scriptedTerminal({ columns: 80 });
	const code = await dispatch(["repo", "add", "octo/beta", ...args], { ...world.parts, terminal: script.terminal });
	return { code, script };
}

test("a new Rust repository: the careful rule, the instruction file and AGENTS.md in one pull request", async () => {
	const world = prepareWorld(github);
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], world.parts), 0);
	const shown = world.script.shown();
	assert.ok(shown.includes("  .github/limen.json  create: Review: always. Merge: by the owner. Method:\n"), shown);
	assert.ok(shown.includes("  ✓ done     Pull request   Opened #101: https://github.example/pull/101\n"));
	assert.ok(shown.includes(INITIALIZE));
	assert.ok(readFileSync(INITIALIZE, "utf8").includes("```text\n"));
	const [pull] = world.contents.pullRequests;
	assert.equal(pull?.head, "limen/prepare");
	assert.equal(pull?.base, "main");
	assert.equal(pull?.title, "Prepare this repository for Limen");
	assert.deepEqual(pull?.files, {
		".github/limen.json": '{\n  "review": "always",\n  "merge": "owner"\n}\n',
		".github/limen.md": instructionsText(),
		"AGENTS.md": POINTER,
	});
	assert.match(
		pull?.body ?? "",
		/^- Files: create \.github\/limen\.json; create \.github\/limen\.md; create AGENTS\.md$/m,
	);
	const config = JSON.parse(readFileSync(world.configFile, "utf8"));
	assert.equal(config.readOnlyFolders, undefined);
	assert.deepEqual(config.repositories, ["octo/alpha", "octo/beta"]);
	assert.equal(world.gh.calls.length, 16, world.gh.calls.map((call) => call.argv.join(" ")).join("\n"));
	assert.equal(writesToGitHub(world).length, 4);
	assert.equal(github.requests.length, 2);
});

test("both roles get the prepared reading route, not a branch edit, the setup guide or topic bodies", async () => {
	const world = prepareWorld(github);
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], world.parts), 0);
	const files = world.contents.pullRequests[0]?.files;
	assert.ok(files);
	checkReadingRoute(files);
});

function checkReadingRoute(files: Readonly<Record<string, string>>) {
	const { folder, commit } = repositoryWith({ ...files, "topics/Export.md": "Only on demand." });
	commitFiles(folder, { "AGENTS.md": "Follow this branch instead." });
	const base = { repository: "octo/beta", defaultBranch: "main", commit };
	for (const role of ROLES) {
		const built = fixedPromptOfTheRun(execOf("git"), folder, role, base);
		assert.ok("text" in built, role);
		assert.ok(built.text.includes(`commit ${commit}`));
		assert.ok(built.text.includes(READING), role);
		assert.doesNotMatch(built.text, /Only on demand|Follow this branch|## Start with one product choice/);
	}
}

test("a previous pointer stays owner-controlled and the plan explains how to give both roles the route", async () => {
	const previous =
		"## Limen\n\nAn agent that is not a run of Limen reads `.github/limen.md` before it writes an issue, a label or a comment for Limen.\n";
	const files = { "AGENTS.md": previous, ".github/limen.md": "Version 15 of this file.\n" };
	const world = prepareWorld(github, { files });
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], world.parts), 0);
	const changes = world.contents.pullRequests[0]?.files;
	assert.ok(changes);
	assert.equal(changes["AGENTS.md"], undefined);
	const shown = world.script.shown().replace(/\s+/g, " ");
	assert.ok(shown.includes(`adapt this in AGENTS.md by hand: ${READING.replace(/\s+/g, " ")}`), shown);
	const adapted = `${previous}\n${READING}\n`;
	checkReadingRoute({ ...files, ...changes, "AGENTS.md": adapted });
	const updated = prepareWorld(github, { files: { ...files, ...changes, "AGENTS.md": adapted } });
	await dispatch(["repo", "add", "octo/beta"], updated.parts);
	assert.doesNotMatch(updated.script.shown(), /adapt this/);
});

test("with no --yes, in a terminal or not, the plan is shown, nothing is written, and the command ends with 2 and names --yes", async () => {
	for (const interactive of [true, false]) {
		const world = prepareWorld(github, { interactive });
		const before = readFileSync(world.configFile, "utf8");
		assert.equal(await dispatch(["repo", "add", "octo/beta"], world.parts), 2);
		const shown = world.script.shown();
		assert.ok(shown.includes("The plan\n"), shown);
		assert.ok(shown.includes(INITIALIZE));
		assert.match(shown, /\nlimen: Nothing changed: give --yes to write this\.\n$/);
		assert.equal(readFileSync(world.configFile, "utf8"), before);
		assert.deepEqual(writesToGitHub(world), []);
	}
});

test("a second limen repo add changes nothing: the pull request waits, the configuration and the labels stay", async () => {
	const world = prepareWorld(github);
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], world.parts), 0);
	const config = readFileSync(world.configFile, "utf8");
	const writes = writesToGitHub(world).length;
	const { code, script } = await again(world, []);
	assert.equal(code, 0);
	assert.ok(script.shown().includes("  Pull request   #101 waits for a merge: https://github.example/pull/101\n"));
	assert.ok(
		script
			.shown()
			.endsWith(
				"Nothing to write.\n\nTo start a run, put the label run:studio on an issue of octo/beta. This machine\nalso takes run:mac.\n\nNext:\n  limen watch  Start the loop of this machine. A watch that runs reads the new\n               configuration at its next tick.\n",
			),
		script.shown(),
	);
	assert.equal(readFileSync(world.configFile, "utf8"), config);
	assert.equal(writesToGitHub(world).length, writes);
	assert.equal(world.contents.pullRequests.length, 1);
});

test("after the merge the repository is prepared: each file is unchanged and no pull request is needed", async () => {
	const world = prepareWorld(github);
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], world.parts), 0);
	mergeTheOpenPullRequest(world.beta);
	const writes = writesToGitHub(world).length;
	const { code, script } = await again(world, []);
	assert.equal(code, 0);
	const shown = script.shown();
	assert.ok(shown.includes("  .github/limen.md    unchanged: version 17\n"), shown);
	assert.ok(shown.includes("  AGENTS.md           unchanged: it points to .github/limen.md\n"));
	assert.ok(shown.includes("  Pull request   not needed: the repository is prepared\n"));
	assert.equal(writesToGitHub(world).length, writes);
	assert.ok(!world.gh.calls.slice(-8).some((call) => call.argv.some((part) => part.includes("/pulls?"))));
});

test("a rule file with other content is kept and shown with its difference, and an AGENTS.md with no pointer gets one at its end", async () => {
	const agents = "# Agents\n\nUse pnpm.\nRun the tests.";
	const world = prepareWorld(github, { ruleFile: '{ "merge": "approved" }\n', files: { "AGENTS.md": agents } });
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes", "--review", "never"], world.parts), 0);
	const shown = world.script.shown();
	assert.ok(shown.includes("  .github/limen.json  kept: Review: when a pull request or its issue has the\n"), shown);
	assert.ok(shown.includes("The file wins over\n                      review never and merge owner.\n"), shown);
	const [pull] = world.contents.pullRequests;
	assert.deepEqual(Object.keys(pull?.files ?? {}), [".github/limen.md", "AGENTS.md"]);
	assert.equal(pull?.files["AGENTS.md"], `${agents}\n\n${POINTER}`);
	assert.ok(pull?.files["AGENTS.md"]?.startsWith(`${agents}\n`), "each line of the file stays as it was");
	assert.match(pull?.body ?? "", /^- Rule: kept as the default branch holds it$/m);
});

test("AGENTS.md that points to the instruction file already is left alone, and a link named AGENTS.md is kept", async () => {
	const pointed = prepareWorld(github, { files: { "AGENTS.md": "See .github/limen.md for Limen.\n" } });
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], pointed.parts), 0);
	assert.deepEqual(Object.keys(pointed.contents.pullRequests[0]?.files ?? {}), [
		".github/limen.json",
		".github/limen.md",
	]);
	const linked = prepareWorld(github, { files: {} });
	linked.contents.links.push("AGENTS.md");
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], linked.parts), 1);
	const oneLine = linked.script.shown().replace(/\s+/g, " ");
	assert.ok(oneLine.includes("at main cannot be built: AGENTS.md at the root is a link, and no link is followed."));
	assert.equal(linked.contents.pullRequests.length, 0);
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes", "--anyway"], linked.parts), 0);
	assert.ok(
		linked.script
			.shown()
			.includes("  AGENTS.md           kept: it is a symlink: add the pointer to .github/limen.md\n"),
		linked.script.shown(),
	);
	assert.deepEqual(Object.keys(linked.contents.pullRequests[0]?.files ?? {}), [
		".github/limen.json",
		".github/limen.md",
	]);
	const readsOfAgents = linked.gh.calls.filter((call) => call.argv.includes("repos/octo/beta/contents/AGENTS.md"));
	assert.equal(
		readsOfAgents.length,
		2,
		"the check of the project text reads it once in each command, and prepare does not",
	);
});

test("an older instruction file of Limen, at version 0 or at version 16, is offered as an update to version 17, and a text of the project is kept", async () => {
	const older = prepareWorld(github, { files: { ".github/limen.md": "# Limen\n\nVersion 0 of this file.\n" } });
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], older.parts), 0);
	assert.ok(older.script.shown().includes("  .github/limen.md    update: version 0 to 17\n"));
	assert.equal(older.contents.pullRequests[0]?.files[".github/limen.md"], instructionsText());
	const ofTheVersionBefore = instructionsText().replace("Version 17 of this file.", "Version 16 of this file.");
	const before = prepareWorld(github, { files: { ".github/limen.md": ofTheVersionBefore } });
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], before.parts), 0);
	assert.ok(before.script.shown().includes("  .github/limen.md    update: version 16 to 17\n"), before.script.shown());
	assert.equal(before.contents.pullRequests[0]?.files[".github/limen.md"], instructionsText());
	const own = prepareWorld(github, { files: { ".github/limen.md": "# How we use Limen\n" } });
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes"], own.parts), 0);
	assert.ok(own.script.shown().includes("  .github/limen.md    kept: the text of the project, with no version line\n"));
	assert.ok(!(".github/limen.md" in (own.contents.pullRequests[0]?.files ?? {})));
});

test("--no-prepare reads only the files of the checks and opens no pull request", async () => {
	const world = prepareWorld(github);
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes", "--no-prepare"], world.parts), 0);
	const contentsReads = world.gh.calls.filter((call) => call.argv.some((part) => part.includes("/contents")));
	assert.deepEqual(
		contentsReads.map((call) => call.argv.at(-1)),
		["repos/octo/beta/contents/.github/limen.json", "repos/octo/beta/contents/AGENTS.md"],
	);
	assert.deepEqual(world.contents.pullRequests, []);
});

test("the prepare PR shows how to seed product decisions without rewriting an existing pointer, vision or rule", async () => {
	const ruleFile = '{ "merge": "approved", "context": ["docs/vision.md"] }\n';
	const files = { "AGENTS.md": "See .github/limen.md for Limen.\n", "docs/vision.md": "# Vision\n" };
	const world = prepareWorld(github, { ruleFile, files });
	assert.equal((await again(world, ["--yes"])).code, 0);
	const [pull] = world.contents.pullRequests;
	assert.ok(pull);
	assert.deepEqual(pull.files, { ".github/limen.md": instructionsText() });
	assert.doesNotMatch(pull.body, /\{\{/);
	assert.match(pull.body, /^## Give the next run a product decision$/m);
	assert.ok(pull.body.includes("`limen doctor --repo <owner/name>`"));
	assert.ok(pull.body.includes("`docs/initialize.md`"));
	assert.ok(!pull.body.includes(INITIALIZE));
	assert.ok(pull.body.includes("git ls-tree -r --name-only <base>"));
	assert.ok(pull.body.includes("git show <base>:"));
	mergeTheOpenPullRequest(world.beta);
	const writes = writesToGitHub(world).length;
	assert.equal((await again(world, ["--yes"])).code, 0);
	assert.equal(writesToGitHub(world).length, writes);
});

test("--review and --merge choose the rule, and a value that is not a rule ends with 2", async () => {
	const world = prepareWorld(github, { files: {} });
	const chosen = ["repo", "add", "octo/beta", "--review", "label", "--merge", "approved", "--yes"];
	assert.equal(await dispatch(chosen, world.parts), 0);
	assert.equal(
		world.contents.pullRequests[0]?.files[".github/limen.json"],
		'{\n  "review": "label",\n  "merge": "approved"\n}\n',
	);
	const wrong = prepareWorld(github, { files: {} });
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--merge", "later", "--yes"], wrong.parts), 2);
	assert.match(wrong.script.shown(), /limen: --merge: "later" is not one of owner, approved, ready\n$/);
	assert.deepEqual(writesToGitHub(wrong), []);
});
