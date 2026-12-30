import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { machineFactsOf } from "../bin/parts.ts";
import type { Exec } from "../host/exec.ts";
import { doctorReport } from "../machine/doctor.ts";
import { planPrepare, readPrepare } from "../machine/prepare.ts";
import { applyRepoAdd, planRepoAdd, repoAddRows } from "../machine/repo-add.ts";
import { failed, ok } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { fileOfTheContentsApi } from "./machine-gh-files.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";

const github = await fakeGitHubOfThisFile();
const SHA = "d".repeat(40);
const RULE = ".github/limen.json";
const POLICY = { review: "always", merge: "owner" } as const;
const TARGET = { ref: "refs/heads/staging", object: { type: "commit", sha: SHA } };

function targetWorld(files: Record<string, string>, branch = ok(TARGET), name = "staging") {
	const repo = repository("octo/alpha", { ruleFile: JSON.stringify(POLICY) });
	for (const [path, text] of Object.entries(files)) {
		repo.contents.answersOfTheContentsApi.set(`${path}?ref=${SHA}`, fileOfTheContentsApi(path, text));
	}
	const world = machineWorld(github, {
		config: { repositories: [repo.name], targetBranches: { [repo.name]: name } },
		repositories: [repo],
	});
	installBoth(github, "octo", ["alpha"]);
	const { machine } = world.parts;
	const refs: string[] = [];
	const gh: Exec = (call) => {
		const path = call.argv.at(-1) ?? "";
		if (path.includes("/git/ref/")) {
			refs.push(path);
			return branch;
		}
		return world.gh.exec(call);
	};
	const program = (binary: string) => (binary === "gh" ? gh : machine.program(binary));
	const parts = { ...world.parts, machine: { ...machine, program } };
	const contents = () => world.gh.calls.flatMap(({ argv }) => argv.filter((path) => path.includes("/contents")));
	const inspect = async () => {
		const report = await doctorReport(machineFactsOf(parts), { repository: "Octo/Alpha", engine: false });
		const finding = (id: string) => report.repositories[0]?.findings.find((check) => check.id === id);
		return { report, finding };
	};
	return { ...world, parts, repo, refs, contents, inspect };
}

test("doctor shows the GitHub default and pins every target file to one fresh branch tip", async () => {
	const world = targetWorld({
		[RULE]: JSON.stringify({ ...POLICY, context: ["spec/target.md"] }),
		"AGENTS.md": "Target instructions",
		"spec/target.md": "Only on staging",
		".github/limen.md": "Our own text",
	});
	const { report, finding } = await world.inspect();
	assert.equal(report.passed, true, JSON.stringify(report));
	assert.match(finding("reach")?.detail ?? "", /default branch is main/);
	assert.match(finding("target")?.detail ?? "", /staging/);
	assert.match(finding("context")?.detail ?? "", /AGENTS.md, spec\/target.md/);
	assert.equal(finding("instructions")?.status, "pass");
	assert.match(finding("base-checks")?.detail ?? "", /^staging has check results/);
	const listed = world.gh.calls.flatMap(({ argv }) => argv.filter((path) => path.includes("/commits?")));
	assert.deepEqual(listed, [`repos/Octo/Alpha/commits?sha=${SHA}&per_page=100`]);
	const labels = finding("labels");
	assert.equal(labels?.status, "warning");
	assert.match(labels.fix, /--no-prepare/);
	assert.deepEqual(world.refs, ["repos/Octo/Alpha/git/ref/heads/staging"]);
	assert.deepEqual(
		world.contents(),
		[RULE, "AGENTS.md", "spec/target.md", ".github/limen.md"].map(
			(path) => `repos/Octo/Alpha/contents/${path}?ref=${SHA}`,
		),
	);
});

test("a missing or invalid target, or one that became the default, never reads default branch files", async () => {
	for (const [branch, defaultBranch, isPrivate] of [
		[failed("Not Found", 404), "main", true],
		[ok({ ...TARGET, ref: "refs/heads/main" }), "main", true],
		[ok({ ...TARGET, object: { type: "commit", sha: "main" } }), "main", true],
		[ok(TARGET), "staging", true],
		[ok(TARGET), "run/7", true],
		[ok(TARGET), "main", false],
	] as const) {
		const world = targetWorld({}, branch);
		world.repo.defaultBranch = defaultBranch;
		world.repo.isPrivate = isPrivate;
		const { report, finding } = await world.inspect();
		assert.equal(report.passed, false);
		assert.equal(finding("target")?.status, "fail");
		assert.match(finding("target")?.detail ?? "", /staging/);
		assert.equal(finding("rule")?.status, "skipped");
		assert.deepEqual(world.contents(), []);
	}
});

test("an internal repository is not private even if GitHub also returns private: true", async () => {
	const world = targetWorld({ [RULE]: JSON.stringify(POLICY) });
	world.repo.visibility = "internal";
	const { finding } = await world.inspect();
	assert.equal(finding("target")?.status, "fail");
	assert.deepEqual(world.contents(), []);
});

test("a default setup plan cannot write a PR after an operator changes the target", async () => {
	const repo = repository("octo/alpha");
	const config = { repositories: [repo.name] };
	const world = machineWorld(github, { config, repositories: [repo] });
	installBoth(github, "octo", ["alpha"]);
	const facts = machineFactsOf(world.parts);
	const plan = await planRepoAdd(facts, repo.name, { opensAPullRequest: true });
	assert.ok("readAs" in plan);
	const prepare = planPrepare(plan.readAs, repo.name, readPrepare(plan.readAs, repo.name), POLICY);
	const rows = repoAddRows(facts, plan, { prepare, rule: JSON.stringify(POLICY), missingLabels: [] });
	for (const next of ["{", JSON.stringify({ ...config, targetBranches: { [repo.name]: "staging" } })]) {
		writeFileSync(world.configFile, next);
		const result = applyRepoAdd(rows);
		assert.equal(result.applied.at(-1)?.outcome, "refused");
		assert.deepEqual(repo.contents.pullRequests, []);
	}
});

test("a target added under an alias cannot enroll its canonical name on the default route", async () => {
	const asked = "octo/old";
	const repo = repository("octo/alpha");
	const world = machineWorld(github, { config: { repositories: ["octo/beta"] }, repositories: [repo] });
	world.gh.repositories.set(asked, repo);
	installBoth(github, "octo", ["old", "alpha"]);
	const facts = machineFactsOf(world.parts);
	const plan = await planRepoAdd(facts, asked, { opensAPullRequest: false });
	assert.ok("readAs" in plan && !plan.inConfiguration);
	const rows = repoAddRows(facts, plan, { prepare: undefined, rule: "", missingLabels: [] });
	const updated = JSON.stringify({ repositories: [asked], targetBranches: { [asked]: "staging" } });
	writeFileSync(world.configFile, updated);
	assert.equal(applyRepoAdd(rows).applied.at(-1)?.outcome, "refused");
	assert.equal(readFileSync(world.configFile, "utf8"), updated);
});

test("setup rechecks both names of a redirect and the GitHub default before writing", async () => {
	const asked = "octo/old";
	const repo = repository("octo/alpha");
	const config = { repositories: [asked, repo.name] };
	const world = machineWorld(github, { config, repositories: [repo] });
	world.gh.repositories.set(asked, repo);
	installBoth(github, "octo", ["old", "alpha"]);
	const facts = machineFactsOf(world.parts);
	const plan = await planRepoAdd(facts, asked, { opensAPullRequest: true });
	assert.ok("readAs" in plan);
	assert.equal(plan.repository, repo.name);
	const prepare = planPrepare(plan.readAs, plan.repository, readPrepare(plan.readAs, plan.repository), POLICY);
	const rows = repoAddRows(facts, plan, { prepare, rule: JSON.stringify(POLICY), missingLabels: [] });
	const refused = () => {
		assert.equal(applyRepoAdd(rows).applied.at(-1)?.outcome, "refused");
		assert.ok(!world.gh.calls.some(({ argv }) => argv.includes("--method")));
	};
	for (const name of [asked, repo.name]) {
		writeFileSync(world.configFile, JSON.stringify({ ...config, targetBranches: { [name]: "staging" } }));
		refused();
	}
	writeFileSync(world.configFile, JSON.stringify(config));
	repo.defaultBranch = "release";
	refused();
	repo.defaultBranch = "main";
	repo.name = "octo/renamed";
	refused();
});

test("doctor --repo never substitutes default branch policy for a malformed target configuration", async () => {
	const world = targetWorld({}, ok(TARGET), "../staging");
	const { report } = await world.inspect();
	assert.equal(report.passed, false);
	assert.match(report.machine.find(({ id }) => id === "config")?.detail ?? "", /targetBranches/);
	assert.deepEqual(world.contents(), []);
});

test("a configured target requires an explicit always review and owner merge policy", async () => {
	for (const rule of [
		undefined,
		"{",
		'{"merge":"owner"}',
		'{"review":"always"}',
		'{"review":"never","merge":"ready"}',
	]) {
		const world = targetWorld(rule === undefined ? {} : { [RULE]: rule });
		const { report, finding } = await world.inspect();
		assert.equal(report.passed, false);
		const check = finding("rule");
		assert.equal(check?.status, "fail");
		assert.equal(check.required, true);
		assert.match(check.fix, /staging/);
		assert.equal(finding("merge-method")?.status, "skipped");
	}
});

test("doctor sends the owner to the target, not a setup pull request, to repair files", async () => {
	const world = targetWorld({ [RULE]: JSON.stringify({ ...POLICY, context: ["missing.md"] }) });
	const { finding } = await world.inspect();
	const context = finding("context");
	assert.equal(context?.status, "fail");
	assert.match(context.detail, /at staging/);
	assert.match(context.fix, /staging/);
	const instructions = finding("instructions");
	assert.equal(instructions?.status, "warning");
	assert.match(instructions.fix, /staging/);
	assert.doesNotMatch(instructions.fix, /repo add/);
});

test("repo add refuses a setup pull request for a configured target even with --anyway", async () => {
	const world = targetWorld({ [RULE]: JSON.stringify(POLICY) });
	const args = ["repo", "add", "Octo/Alpha", "--anyway", "--yes"];
	assert.equal(await dispatch(args, world.parts), 1);
	assert.match(world.script.shown(), /staging/);
	assert.match(world.script.shown(), /--no-prepare/);
	assert.deepEqual(world.gh.calls, []);
	assert.equal(await dispatch([...args, "--no-prepare"], world.parts), 0);
	assert.ok(world.gh.calls.some(({ argv }) => argv[0] === "label"));
	assert.deepEqual(world.repo.contents.pullRequests, []);
	assert.ok(world.contents().every((path) => path.endsWith(`?ref=${SHA}`)));
});

test("a redirected repository name cannot open a setup pull request against a configured target's default", async () => {
	const world = targetWorld({ [RULE]: JSON.stringify(POLICY) });
	world.gh.repositories.set("octo/old", world.repo);
	assert.equal(await dispatch(["repo", "add", "octo/old", "--anyway", "--yes"], world.parts), 1);
	assert.match(world.script.shown(), /octo\/alpha/);
	assert.ok(!world.gh.calls.some(({ argv }) => argv[0] === "label" || argv.includes("--method")));
});
