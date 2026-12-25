import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";
import { mergeTheOpenPullRequest, writesToGitHub } from "./repo-prepare-world.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

const github = await fakeGitHubOfThisFile();

const ONE = { repositories: ["octo/alpha"] };
const labelsCreated = (world: ReturnType<typeof machineWorld>) =>
	world.gh.calls.filter((call) => call.argv[0] === "label").map((call) => call.argv[2]);

function builderMissing() {
	const world = machineWorld(github, { config: ONE, repositories: [repository("octo/beta")] });
	installBoth(github, "octo", ["alpha"]);
	return { world, before: readFileSync(world.configFile, "utf8") };
}

test("limen repo add --no-prepare shows the checks and one plan, creates the missing labels, adds the repository and says how to start a run", async () => {
	const world = machineWorld(github, { config: ONE, repositories: [repository("Octo/Beta", { labels: ["review"] })] });
	installBoth(github, "octo", ["alpha", "beta"]);
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--yes", "--no-prepare"], world.parts), 0);
	assert.equal(
		world.script.shown(),
		[
			"Add octo/beta to this machine",
			"",
			"  ✓ pass     Reach         Private; the default branch is main. Read as octo,",
			"                           the login of gh.",
			"  ✓ pass     Issues        Issues are on.",
			"  ✓ pass     Builder App   limen-builder-octo is installed here.",
			"  ✓ pass     Reviewer App  limen-reviewer-octo is installed here.",
			"  ✓ pass     Rule file     No rule file, so the default holds. Review: when a",
			"                           pull request or its issue has the label review, which",
			"                           a run can ask for. Merge: by code, after an approval.",
			"                           Method: squash. To merge yourself, put",
			'                           {"merge":"owner"} in .github/limen.json on the',
			"                           default branch.",
			"  ✓ pass     Project text  No AGENTS.md and no listed file: a run gets no",
			"                           project text.",
			"  ✓ pass     Merge method  The repository allows squash, the method of the rule.",
			"  ✓ pass     Secrets       The repository has no Actions secret.",
			"",
			"The plan",
			"",
			"  Labels         create on Octo/Beta: run:studio, run:mac, needs-owner, stop,",
			"                 fast",
			"  Configuration  change ~/.config/limen/config.json: add Octo/Beta",
			"",
			"Optional: initialize project knowledge with your agent. Copy the prompt from:",
			join(import.meta.dirname, "..", "docs", "initialize.md"),
			"",
			"  ✓ done     Labels         Created run:studio, run:mac, needs-owner, stop,",
			"                            fast.",
			"  ✓ done     Configuration  Wrote ~/.config/limen/config.json.",
			"",
			"To start a run, put the label run:studio on an issue of Octo/Beta. This machine",
			"also takes run:mac.",
			"",
			"Next:",
			"  limen watch  Start the loop of this machine. A watch that runs reads the new",
			"               configuration at its next tick.",
			"",
		].join("\n"),
	);
	assert.deepEqual(JSON.parse(readFileSync(world.configFile, "utf8")).repositories, ["octo/alpha", "Octo/Beta"]);
	assert.deepEqual(labelsCreated(world), ["run:studio", "run:mac", "needs-owner", "stop", "fast"]);
});

test("limen repo add creates a label for each engine profile of this machine, and the doctor warns while one is missing", async () => {
	const engines = { deep: { provider: "one", model: "large-model", thinking: "high" } };
	const labels = ["run:studio", "run:mac", "needs-owner", "review", "stop", "fast"];
	const world = machineWorld(github, {
		config: { ...ONE, engines },
		repositories: [repository("octo/alpha", { labels })],
	});
	installBoth(github, "octo", ["alpha"]);
	const labelsCheck = async () => {
		const { terminal, shown } = scriptedTerminal();
		await dispatch(["doctor", "--json"], { ...world.parts, terminal });
		const [group] = JSON.parse(shown()).repositories;
		return group.checks.find((check: { id: string }) => check.id === "labels");
	};
	assert.equal(
		(await labelsCheck()).detail,
		"engine:deep is missing, so an issue cannot ask this machine for a run with it.",
	);
	assert.equal(await dispatch(["repo", "add", "octo/alpha", "--yes", "--no-prepare"], world.parts), 0);
	assert.deepEqual(labelsCreated(world), ["engine:deep"]);
	assert.equal(
		(await labelsCheck()).detail,
		"The labels of the places and the engine profiles of this machine exist: run:studio, run:mac, engine:deep.",
	);
});

test("with the builder not installed and no --anyway, nothing is written, the exit code is 1, and the line names --anyway", async () => {
	const { world, before: content } = builderMissing();
	assert.equal(await dispatch(["repo", "add", "octo/beta"], world.parts), 1);
	const lines = world.script.lines();
	assert.ok(lines.includes("                           fix: Add octo/beta to the installation:"), world.script.shown());
	assert.ok(lines.includes("                                https://github.com/settings/installations/777"));
	assert.deepEqual(lines.slice(-6), [
		"  ✓ pass     Secrets       The repository has no Actions secret.",
		"A required check failed, so nothing was written. --anyway adds it all the same.",
		"",
		"Next:",
		"  limen repo add octo/beta  Run it again after the fix above.",
		"",
	]);
	assert.equal(readFileSync(world.configFile, "utf8"), content);
	assert.deepEqual(labelsCreated(world), []);
});

test("with the builder not installed, --anyway --yes adds it, and the next step checks it again", async () => {
	const flagged = builderMissing();
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--anyway", "--yes"], flagged.world.parts), 0);
	assert.ok(
		flagged.world.script.lines().includes("  limen doctor --repo octo/beta  Run it again after the fix above."),
	);
	assert.deepEqual(JSON.parse(readFileSync(flagged.world.configFile, "utf8")).repositories, [
		"octo/alpha",
		"octo/beta",
	]);
	const refused = builderMissing();
	assert.equal(await dispatch(["repo", "add", "octo/beta", "--no-anyway"], refused.world.parts), 1);
	assert.equal(readFileSync(refused.world.configFile, "utf8"), refused.before);
});

test("with no name the command ends with 2 and names the form; a wrong name ends with 2 and says why", async () => {
	const none = machineWorld(github, { config: ONE });
	assert.equal(await dispatch(["repo", "add"], none.parts), 2);
	assert.equal(none.script.shown(), "limen: name the repository: limen repo add <owner/name>\n");
	const two = machineWorld(github, { config: ONE });
	assert.equal(await dispatch(["repo", "add", "octo/alpha", "octo/beta"], two.parts), 2);
	assert.equal(two.script.shown(), 'limen: unexpected argument "octo/beta"\n');
	const wrong = machineWorld(github, { config: ONE });
	assert.equal(await dispatch(["repo", "add", "beta"], wrong.parts), 2);
	assert.equal(wrong.script.shown(), 'limen: "beta" is not owner/name, for example octo/alpha.\n');
});

test("a repository that is in the configuration already is said so, still gets its missing labels, none of them on:<machine>, state:approved or state:answered, and ends with 0", async () => {
	const world = machineWorld(github, { config: ONE, repositories: [repository("octo/alpha")] });
	installBoth(github, "octo", []);
	const content = readFileSync(world.configFile, "utf8");
	assert.equal(await dispatch(["repo", "add", "OCTO/alpha", "--yes", "--no-prepare"], world.parts), 0);
	assert.ok(
		world.script.lines().includes("  Configuration  unchanged: octo/alpha is in ~/.config/limen/config.json"),
		world.script.shown(),
	);
	assert.ok(!world.script.shown().includes("anyway"));
	assert.equal(readFileSync(world.configFile, "utf8"), content);
	assert.deepEqual(labelsCreated(world), ["run:studio", "run:mac", "needs-owner", "review", "stop", "fast"]);
});

test("a first limen repo add on a machine with no configuration file creates the file", async () => {
	const world = machineWorld(github, { repositories: [repository("octo/alpha")] });
	installBoth(github, "octo", ["alpha"]);
	assert.equal(existsSync(world.configFile), false);
	assert.equal(await dispatch(["repo", "add", "octo/alpha", "--yes", "--no-prepare"], world.parts), 0);
	assert.equal(readFileSync(world.configFile, "utf8"), '{\n\t"repositories": [\n\t\t"octo/alpha"\n\t]\n}\n');
});

test("the first task adds run:desk after the place changes, before doctor and without a second setup PR", async () => {
	const repo = repository("octo/hello-limen");
	const world = machineWorld(github, { repositories: [repo] });
	installBoth(github, "octo", ["hello-limen"]);
	const watch = { ...world.parts.watch, home: realpathSync(world.home) };
	async function run(args: string[], expected = 0) {
		const script = scriptedTerminal();
		const code = await dispatch(args, { ...world.parts, watch, terminal: script.terminal });
		assert.equal(code, expected, script.shown());
		return script.shown();
	}
	const prepare = ["repo", "add", repo.name, "--review", "always", "--merge", "owner"];
	await run(prepare, 2);
	assert.deepEqual(writesToGitHub(world), []);
	assert.equal(existsSync(world.configFile), false);
	await run([...prepare, "--yes"]);
	assert.ok(repo.labels.includes("run:studio"));
	mergeTheOpenPullRequest(repo);
	assert.deepEqual(JSON.parse(repo.ruleFile ?? ""), { review: "always", merge: "owner" });

	const guide = readFileSync(join(import.meta.dirname, "..", "docs", "getting-started.md"), "utf8");
	const steps = guide.split("```json\n")[1] ?? "";
	const config = JSON.parse(steps.split("```")[0] ?? "");
	assert.deepEqual(config.repositories, JSON.parse(readFileSync(world.configFile, "utf8")).repositories);
	assert.equal(config.limits.mostRunsAtOneTime, 1);
	assert.equal(config.runsFolder, "/PATH/TO/YOUR/RUNS");
	const edited = JSON.stringify({ ...config, runsFolder: realpathSync(world.parts.tempFolder) });
	writeFileSync(world.configFile, edited);
	const doctor = ["doctor", "--repo", repo.name, "--engine", "--json"];
	const before = JSON.parse(await run(doctor));
	const labels = (check: { id: string }) => check.id === "labels";
	const missing = before.repositories[0].checks.find(labels);
	assert.equal(missing.status, "warning");
	assert.match(missing.detail, /run:desk is missing/);

	const reconcile = ["repo", "add", repo.name, "--no-prepare"];
	const writes = writesToGitHub(world).length;
	assert.match(await run(reconcile, 2), /create on octo\/hello-limen: run:desk/);
	assert.equal(writesToGitHub(world).length, writes);
	assert.equal(readFileSync(world.configFile, "utf8"), edited);
	await run([...reconcile, "--yes"]);
	assert.ok(repo.labels.includes("run:desk"));
	assert.match(await run(reconcile), /Nothing to write\./);
	assert.equal(writesToGitHub(world).length, writes + 1);
	assert.equal(repo.contents.pullRequests.length, 1);
	assert.equal(readFileSync(world.configFile, "utf8"), edited);
	const after = JSON.parse(await run(doctor));
	const present = after.repositories[0].checks.find(labels);
	assert.equal(present.status, "pass");
	assert.match(present.detail, /run:desk/);
	assert.equal(after.checks.find((check: { id: string }) => check.id === "engine").status, "pass");
	const route = JSON.parse(await run(["doctor", "--admission", "review", "run:desk", "--json"]));
	assert.equal(route.state, "served");
	const commands = steps.split("\n").filter((line) => line.startsWith("limen "));
	assert.deepEqual(commands, [
		'limen repo add "$repo" --no-prepare',
		'limen repo add "$repo" --no-prepare --yes',
		'limen doctor --repo "$repo" --engine --json',
		"limen watch",
	]);
});

test("repo add checks the XDG reference store on both read and write, not the default store", async () => {
	const { parts, gh, script } = machineWorld(github, { repositories: [repository("octo/beta")] });
	installBoth(github, "octo", ["alpha", "beta"]);
	const home = realpathSync(parts.watch.home);
	const original = join(home, ".config");
	const xdg = join(home, "xdg");
	renameSync(original, xdg);
	const watch = { ...parts.watch, home, environment: { ...parts.watch.environment, XDG_CONFIG_HOME: xdg } };
	const { configFile } = limenPlacesOf(watch);
	const references = { "octo/alpha": [{ id: "alpha", sha256: "a".repeat(64) }] };
	const add = () => dispatch(["repo", "add", "octo/beta", "--yes", "--no-prepare"], { ...parts, watch });
	const unsafe = JSON.stringify({ ...ONE, references, readOnlyFolders: [xdg] });
	writeFileSync(configFile, unsafe);
	assert.equal(await add(), 1, script.shown());
	assert.match(script.shown(), /reference folder overlaps/);
	assert.deepEqual(gh.calls, []);
	assert.equal(readFileSync(configFile, "utf8"), unsafe);
	const safe = { ...ONE, references, readOnlyFolders: [original] };
	writeFileSync(configFile, JSON.stringify(safe));
	assert.equal(await add(), 0, script.shown());
	assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), {
		...safe,
		repositories: ["octo/alpha", "octo/beta"],
	});
});

test("a configuration that the read refuses stops the command before any check, and nothing is written", async () => {
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"], colour: "red" } });
	const content = readFileSync(world.configFile, "utf8");
	assert.equal(await dispatch(["repo", "add", "octo/beta"], world.parts), 1);
	assert.match(world.script.shown(), /the field "colour" is not known; .* Correct it first; nothing was written\.\n$/);
	assert.equal(readFileSync(world.configFile, "utf8"), content);
	assert.deepEqual(world.gh.calls, []);
});
