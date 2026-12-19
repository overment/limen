import assert from "node:assert/strict";
import { test } from "node:test";
import { machineFactsOf } from "../bin/parts.ts";
import { doctorReport } from "../machine/doctor.ts";
import { instructionsText } from "../machine/repository-templates.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { fakeContents } from "./machine-gh-files.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";

const github = await fakeGitHubOfThisFile();

async function checkOf(id: string, files: Record<string, string>) {
	const world = machineWorld(github, {
		config: { repositories: ["octo/alpha"] },
		repositories: [repository("octo/alpha", { contents: fakeContents(files) })],
	});
	installBoth(github, "octo", ["alpha"]);
	const report = await doctorReport(machineFactsOf(world.parts), { repository: undefined, engine: false });
	const finding = report.repositories[0]?.findings.find((each) => each.id === id);
	return { finding };
}

const shown = (finding: { status: string; detail: string; fix?: string } | undefined) =>
	[finding?.status, finding?.detail, finding?.fix].filter(Boolean).join(" | ");

test("the check instructions warns for a missing file and for an older version, and passes the text of the project", async () => {
	assert.equal(
		shown((await checkOf("instructions", { ".github/limen.md": "Version 0 of this file.\n" })).finding),
		"warning | .github/limen.md is version 0, and this Limen writes version 17. | limen repo add octo/alpha offers it in a pull request.",
	);
	assert.equal(
		shown((await checkOf("instructions", { ".github/limen.md": "# Our rules for agents\n" })).finding),
		"pass | .github/limen.md is the text of the project, with no version line.",
	);
	assert.equal(
		shown((await checkOf("instructions", { ".github/limen.md": instructionsText() })).finding),
		"pass | .github/limen.md is version 17.",
	);
	assert.equal((await checkOf("instructions", {})).finding?.status, "warning");
});
