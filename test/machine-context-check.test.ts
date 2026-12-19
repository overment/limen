import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { machineFactsOf } from "../bin/parts.ts";
import { doctorReport } from "../machine/doctor.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { fakeContents, fileOfTheContentsApi } from "./machine-gh-files.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";
import {
	type FilesOfATest,
	MOST_BYTES_OF_THE_PROJECT_TEXT_IN_THE_SPEC,
	PROJECT_TEXTS_THAT_CANNOT_BE_BUILT,
	ruleListing,
} from "./project-repository.ts";

const github = await fakeGitHubOfThisFile();

const RULE = ".github/limen.json";

function answerOfAPath(files: FilesOfATest, path: string): unknown {
	const file = files[path];
	if (file === undefined || file === null) {
		return Object.keys(files).some((each) => each.startsWith(`${path}/`)) ? [] : undefined;
	}
	if (typeof file === "string" || file instanceof Uint8Array) {
		return fileOfTheContentsApi(path, file);
	}
	if ("submodule" in file) {
		return { type: "submodule", path };
	}
	const target = posix.normalize(posix.join(posix.dirname(path), file.link));
	const followed = files[target];
	const githubFollowsALinkToAFile = typeof followed === "string" || followed instanceof Uint8Array;
	return githubFollowsALinkToAFile
		? fileOfTheContentsApi(path, followed, file.link)
		: { type: "symlink", path, target: file.link };
}

function contentsApiOf(files: FilesOfATest) {
	const contents = fakeContents();
	const paths = Object.keys(files).flatMap((path) =>
		path.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/")),
	);
	for (const path of new Set(paths)) {
		const answer = answerOfAPath(files, path);
		if (answer !== undefined) {
			contents.answersOfTheContentsApi.set(path, answer);
		}
	}
	return contents;
}

function worldWith(files: FilesOfATest, listed = "octo/alpha") {
	const world = machineWorld(github, {
		config: { repositories: [listed] },
		repositories: [repository("octo/alpha", { contents: contentsApiOf(files) })],
	});
	installBoth(github, "octo", ["alpha"]);
	return world;
}

async function contextOf(files: FilesOfATest) {
	const world = worldWith(files);
	const report = await doctorReport(machineFactsOf(world.parts), { repository: undefined, engine: false });
	const finding = report.repositories[0]?.findings.find((each) => each.id === "context");
	return { world, report, finding };
}

test("doctor checks required knowledge pins and local exports without showing their contents", async () => {
	const id = "street";
	const data = JSON.stringify({
		id,
		revision: "f".repeat(40),
		documents: [{ path: "vision.md", text: "Synthetic idea" }],
	});
	const pin = { id, sha256: createHash("sha256").update(data).digest("hex") };
	const world = worldWith({ [RULE]: JSON.stringify({ knowledge: [pin] }) });
	const facts = { ...machineFactsOf(world.parts), home: realpathSync(world.home) };
	const inspect = async () => {
		const report = await doctorReport(facts, { repository: undefined, engine: false });
		assert.ok(!JSON.stringify(report).includes("Synthetic idea"));
		return report.repositories[0]?.findings.find((f) => f.id === "context");
	};
	assert.match((await inspect())?.detail ?? "", /No matching knowledge grant/);
	writeFileSync(world.configFile, JSON.stringify({ repositories: ["octo/alpha"], knowledge: { "octo/alpha": [pin] } }));
	assert.equal((await inspect())?.status, "fail");
	const folder = join(dirname(world.places.appsFile), "references");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, `${pin.sha256}.json`), data);
	const ok = await inspect();
	assert.equal(ok?.status, "pass", ok?.detail);
	assert.match(ok.detail, /Verified knowledge: street/);
});

const readsOfTheContentsApi = (world: ReturnType<typeof machineWorld>) =>
	world.gh.calls.map((call) => call.argv.at(-1) ?? "").filter((path) => path.includes("/contents/"));

test("a pass names the count of files and their bytes of the 128 KB, and the check reads each file once", async () => {
	const { world, finding } = await contextOf({
		"AGENTS.md": "# Agents\n",
		[RULE]: ruleListing("spec/vision.md", "notes/the plan.md"),
		"spec/vision.md": "é\n",
		"notes/the plan.md": "Plan\n",
	});
	assert.equal(finding?.status, "pass");
	assert.equal(finding?.required, true);
	assert.equal(
		finding?.detail,
		"3 files, 17 of the 131,072 bytes that a run may get: AGENTS.md, spec/vision.md, notes/the plan.md.",
	);
	assert.deepEqual(readsOfTheContentsApi(world), [
		"repos/octo/alpha/contents/.github/limen.json",
		"repos/octo/alpha/contents/AGENTS.md",
		"repos/octo/alpha/contents/spec/vision.md",
		"repos/octo/alpha/contents/notes/the%20plan.md",
		"repos/octo/alpha/contents/.github/limen.md",
	]);
});

test("a repository with no AGENTS.md and no list passes with one request, the read of AGENTS.md", async () => {
	const { world, finding } = await contextOf({});
	assert.equal(finding?.status, "pass");
	assert.equal(finding?.detail, "No AGENTS.md and no listed file: a run gets no project text.");
	const ofTheCheck = readsOfTheContentsApi(world).filter((path) => !path.endsWith("/.github/limen.md"));
	assert.deepEqual(ofTheCheck, ["repos/octo/alpha/contents/.github/limen.json", "repos/octo/alpha/contents/AGENTS.md"]);
});

const casesOfTheStart = PROJECT_TEXTS_THAT_CANNOT_BE_BUILT.filter(
	(each): each is [string, FilesOfATest, string] => typeof each[2] === "string",
);

for (const [name, files, fault] of casesOfTheStart) {
	test(`the check fails on ${name} with the sentence that the start of a run gives`, async () => {
		const { finding, report } = await contextOf(files);
		assert.equal(finding?.status, "fail");
		assert.equal(finding?.detail, `The project text of octo/alpha at main cannot be built: ${fault}.`);
		assert.equal(report.passed, false);
	});
}

test("the fix of a fail names the file to change", async () => {
	const fixOf = async (files: FilesOfATest) => {
		const { finding } = await contextOf(files);
		return finding !== undefined && "fix" in finding ? finding.fix : "";
	};
	assert.equal(await fixOf({ [RULE]: "{" }), "Correct .github/limen.json on the default branch.");
	assert.equal(
		await fixOf({ "AGENTS.md": new Uint8Array([0xc3, 0x28]) }),
		"Make AGENTS.md a plain text file on the default branch, or remove it.",
	);
	assert.equal(
		await fixOf({ [RULE]: ruleListing("spec/vision.md") }),
		'Make "spec/vision.md" a plain text file on the default branch, or take it out of the field "context" of .github/limen.json.',
	);
	assert.equal(
		await fixOf({ "AGENTS.md": "a".repeat(MOST_BYTES_OF_THE_PROJECT_TEXT_IN_THE_SPEC + 1) }),
		'Shorten AGENTS.md or a file that the field "context" of .github/limen.json lists, or list fewer files, on the default branch.',
	);
});

test("a file that GitHub gives with no content, as each file over 1 MB, fails with its size", async () => {
	const world = worldWith({ [RULE]: ruleListing("big.md") });
	const over = { type: "file", path: "big.md", encoding: "none", content: "", size: 2_000_000 };
	world.gh.repositories.get("octo/alpha")?.contents.answersOfTheContentsApi.set("big.md", over);
	const report = await doctorReport(machineFactsOf(world.parts), { repository: undefined, engine: false });
	const finding = report.repositories[0]?.findings.find((each) => each.id === "context");
	assert.equal(
		finding?.detail,
		'The project text of octo/alpha at main cannot be built: "big.md" is 2,000,000 bytes, and the limit is 131,072.',
	);
});

test("limen repo add writes nothing when the project text cannot be built, unless --anyway", async () => {
	const missing = { [RULE]: ruleListing("spec/vision.md") };
	const refused = worldWith(missing, "octo/beta");
	const before = readFileSync(refused.configFile, "utf8");
	assert.equal(await dispatch(["repo", "add", "octo/alpha", "--yes"], refused.parts), 1);
	assert.match(refused.script.shown(), /A required check failed, so nothing was written\./);
	assert.equal(readFileSync(refused.configFile, "utf8"), before);
	assert.ok(!refused.gh.calls.some((call) => call.argv[0] === "label" || call.argv.includes("--method")));
	const anyway = worldWith(missing, "octo/beta");
	assert.equal(await dispatch(["repo", "add", "octo/alpha", "--yes", "--anyway", "--no-prepare"], anyway.parts), 0);
	assert.ok(anyway.gh.calls.some((call) => call.argv[0] === "label"));
});
