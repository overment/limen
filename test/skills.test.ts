import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import type { Role } from "../extension/roles.ts";
import { readSandboxSettings } from "../extension/sandbox-settings.ts";
import { readGuard, skillPathsOf } from "../extension/skills.ts";
import { configOfContent, parseMachineConfig } from "../host/config.ts";
import { ENGINE_DEFAULTS, oneAnswer } from "../host/engine.ts";
import { execOf } from "../host/exec.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { sandboxChoiceOf, writeSandboxSettings } from "../host/sandbox-choice.ts";
import { sandboxForStart } from "../host/settings.ts";
import { prepareSkills, type SkillGrant } from "../host/skills.ts";
import { commitFiles, gitIn } from "./project-repository.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const ALPHA = "octo/alpha";
const BETA = "octo/beta";
const SKILL = ".agents/skills/tides/SKILL.md";
const BASE = "---\nname: tides\ndescription: Check the tides.\n---\nBase.\n";
const machine = { platform: "linux", home: "/home/a" };
const git = execOf("git");

function run() {
	const { folder, record } = createRunFolder(tempFolderOfATest("limen-skills-"), "alpha-7-builder-1");
	mkdirSync(folder.code);
	gitIn(folder.code, "init", "-q", "--initial-branch=main");
	const base = commitFiles(folder.code, { [SKILL]: BASE, ".agents/skills/tides/chart": new Uint8Array([0, 255]) });
	const select = (role: Role, grant?: SkillGrant) => prepareSkills(git, folder, record, base, role, grant);
	return { ...folder, folder, record, base, select };
}

test("the final machine read selects each level per repository and role, including revocation", () => {
	const path = join(tempFolderOfATest("limen-grant-"), "config.json");
	const write = (grant: object) =>
		writeFileSync(
			path,
			JSON.stringify({
				repositories: [ALPHA, BETA],
				skills: { [ALPHA]: grant },
			}),
		);
	const sandbox = sandboxChoiceOf({}, machine);
	write({ project: true });
	const alpha = sandboxForStart(sandbox, ALPHA, path, machine);
	assert.equal(sandboxForStart(alpha, BETA, path, machine).skillGrant, undefined);
	const { select, record, work, code } = run();
	assert.deepEqual(select("maintainer", alpha.skillGrant), []);
	const skills = select("reviewer", alpha.skillGrant);
	assert.deepEqual(skills, ["limen", "checkout"]);
	assert.deepEqual(skillPathsOf(code, skills), [join(work, "skills"), join(code, ".agents/skills")]);
	writeSandboxSettings(record, { ...alpha, skills });
	assert.deepEqual(readSandboxSettings(record.dir, "linux").skills, skills);
	const example = "skills/compare-failures/SKILL.md";
	assert.deepEqual(readFileSync(join(work, example)), readFileSync(resolve(example)));
	assert.deepEqual(readFileSync(join(work, "project-skills/tides/chart")), Buffer.from([0, 255]));
	write({ limen: ["maintainer"], project: ["maintainer"] });
	const changed = sandboxForStart(alpha, ALPHA, path, machine);
	const next = run();
	assert.deepEqual(next.select("reviewer", changed.skillGrant), []);
	assert.deepEqual(next.select("builder", changed.skillGrant), []);
	assert.deepEqual(next.select("maintainer", changed.skillGrant), ["limen", "checkout"]);
	writeFileSync(path, JSON.stringify({ repositories: [ALPHA] }));
	const revoked = sandboxForStart(changed, ALPHA, path, machine);
	assert.equal(revoked.skillGrant, undefined);
	const defaults = run();
	assert.deepEqual(defaults.select("maintainer"), []);
	assert.deepEqual(defaults.select("builder"), ["limen"]);
	assert.equal(existsSync(join(defaults.work, "project-skills")), false);
});

test("skill grants reject unknown repositories, levels, duplicate keys and bad roles", () => {
	for (const skills of [
		{ [BETA]: { project: true } },
		{ [ALPHA]: { all: true } },
		{ [ALPHA]: { project: ["builder", "builder"] } },
		{ [ALPHA]: { limen: ["landing"] } },
		{ [ALPHA]: { project: "*" } },
	]) {
		const config = configOfContent("config.json", { repositories: [ALPHA], skills }, machine);
		assert.ok(typeof config === "string" && config.includes("skills"));
	}
	assert.throws(() => parseMachineConfig('{"skills":{},"skills":{}}'), /duplicate/);
});

test("a changed or linked checkout cannot supply instructions, and its files stay intact", () => {
	for (const linked of [true, false]) {
		const { code, work, select } = run();
		const path = join(code, SKILL);
		if (linked) {
			rmSync(join(code, ".agents"), { recursive: true });
			symlinkSync(dirname(code), join(code, ".agents"));
		} else {
			commitFiles(code, { [SKILL]: "From the pull request.", ".agents/skills/new.md": "Extra." });
		}
		const skills = select("reviewer", { limen: [], project: ["reviewer"] });
		assert.deepEqual(skills, ["base"]);
		assert.deepEqual(skillPathsOf(code, skills), [join(work, "project-skills")]);
		const read = readGuard(code, join(work, "AGENTS.override.md"), skills);
		assert.equal(readFileSync(read(join(work, "project-skills/tides/SKILL.md")), "utf8"), BASE);
		assert.equal(readFileSync(read(path), "utf8"), BASE);
		assert.equal(existsSync(join(work, "project-skills/new.md")), false);
		if (!linked) {
			assert.equal(readFileSync(path, "utf8"), "From the pull request.");
		}
	}
});

test("a link beside a base skill disables that level rather than letting the loader follow it", () => {
	const { folder, record } = run();
	const base = commitFiles(folder.code, { ".agents/skills/alias": { link: "../../other" } });
	const grant = { limen: ["builder"], project: ["builder"] } as const;
	assert.deepEqual(prepareSkills(git, folder, record, base, "builder", grant), ["limen"]);
	assert.match(readFileSync(record.path("log"), "utf8"), /Project skills.*link/);
});

test("no project tree at the base, no installed skills, and landing mean no skill paths", () => {
	const { folder, record } = run();
	const base = commitFiles(folder.code, { ".agents/skills": null });
	commitFiles(folder.code, { [SKILL]: BASE });
	const grant = { limen: ["builder"], project: ["builder"] } as const;
	assert.deepEqual(prepareSkills(git, folder, record, base, "builder", grant, join(folder.root, "missing")), []);
	const engine = { ...ENGINE_DEFAULTS, bridge: { path: undefined, providers: [] } };
	for (const adapter of [undefined, "/adapter"]) {
		const launch = oneAnswer(engine, adapter);
		assert.ok(launch.includes("--no-skills") && !launch.includes("--skill"));
	}
});
