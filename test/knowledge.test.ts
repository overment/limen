import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { exportLibrary } from "../bin/knowledge-export.ts";
import { initialKnowledge, knowledgeOf, libraryOf, missingPin } from "../extension/knowledge.ts";
import { knowledgeTools } from "../extension/knowledge-tools.ts";
import { ruleOfFile } from "../github/repository-rule.ts";
import { readMachineConfig } from "../host/config.ts";
import { execOf } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { fixedPromptOfTheRun } from "../host/run-folder.ts";
import { sandboxChoiceOf, textOfTheSandboxSettings } from "../host/sandbox-choice.ts";
import { sandboxForStart } from "../host/settings.ts";
import { commitFiles, repositoryWith } from "./project-repository.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const revision = "a".repeat(40);
const pin = { id: "street", sha256: "1".repeat(64) };
const shared = { id: "design", sha256: "2".repeat(64) };
const doc = { path: "vision.md", text: "A walkable city", always: true };
const sample = { id: "street", revision, documents: [doc, { path: "Traffic.md", text: "A crosswalk" }] };
const rule = (knowledge: unknown) => JSON.stringify({ knowledge });
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function machine() {
	const home = realpathSync(tempFolderOfATest("limen-knowledge-"));
	const facts = { home, platform: "darwin", environment: {} };
	const { appsFile, configFile } = limenPlacesOf(facts);
	const folder = join(dirname(appsFile), "references");
	mkdirSync(folder, { recursive: true });
	const put = (data: object) => {
		const text = JSON.stringify(data);
		const sha256 = hash(text);
		writeFileSync(join(folder, `${sha256}.json`), text);
		return sha256;
	};
	return { facts, folder, configFile, put, hidden: [dirname(appsFile)] };
}

function reader(libraries: Parameters<typeof knowledgeTools>[0]) {
	const tools = knowledgeTools(libraries);
	return async (kind: string, params: Record<string, unknown>) => {
		const tool = tools.find((t) => t.name === `knowledge_${kind}`);
		assert.ok(tool);
		const result = await tool.execute("call", params, undefined, undefined, {});
		return JSON.parse(result.content[0]?.text ?? "");
	};
}

test("two Git repositories export only committed pages; a shared library and a sibling with the same filename stay distinct", async () => {
	const { folder, hidden } = machine();
	const one = repositoryWith({
		"vision.md": doc.text,
		"Design notes/Traffic.md": "Use a crosswalk.",
		"excluded.md": "Unselected.",
	});
	const two = repositoryWith({ "vision.md": "Check sight lines near the crosswalk." });
	writeFileSync(join(one.folder, "vision.md"), "Working tree change");
	const manifest = JSON.stringify({
		id: "street",
		revision: one.commit,
		documents: [{ path: "vision.md", always: true }, { path: "Design notes/Traffic.md" }],
	});
	assert.throws(() => exportLibrary(join(one.folder, "Design notes"), manifest, folder), /root/);
	const a = exportLibrary(one.folder, manifest, folder);
	const b = exportLibrary(
		two.folder,
		JSON.stringify({ id: "design", revision: two.commit, documents: [{ path: "vision.md" }] }),
		folder,
	);
	const exported = join(folder, `${a.sha256}.json`);
	assert.equal(statSync(exported).mode & 0o777, 0o600);
	assert.throws(() => exportLibrary(one.folder, manifest, folder), /EEXIST/);
	assert.equal(readdirSync(folder).length, 2);
	const input = await knowledgeOf(hidden, [a, b]);
	const other = await knowledgeOf(hidden, [b]);
	assert.ok(
		input.initial.includes(one.commit) && input.initial.includes(two.commit) && input.initial.includes(doc.text),
	);
	assert.doesNotMatch(input.initial, /Working tree|Unselected|crosswalk|sight lines/);
	assert.doesNotMatch(readFileSync(exported, "utf8"), /Working tree|Unselected/);
	const read = reader(input.libraries),
		sibling = reader(other.libraries);
	const paths = ["street/vision.md", "street/Design notes/Traffic.md", "design/vision.md"];
	assert.deepEqual(await read("list", {}), { paths });
	assert.deepEqual(await sibling("list", {}), { paths: paths.slice(2) });
	assert.deepEqual(await read("search", { query: "CrossWalk" }), { paths: paths.slice(1) });
	assert.deepEqual(await read("search", { query: ".*" }), { paths: [] });
	assert.deepEqual(await read("search", { query: "vision", source: "street" }), { paths: paths.slice(0, 1) });
	assert.deepEqual(await read("list", { source: "design" }), { paths: paths.slice(2) });
	writeFileSync(exported, "Changed");
	assert.deepEqual(await read("read", { path: paths[0] }), {
		evidence: { source: "street", path: paths[0], text: doc.text, revision: one.commit },
	});
	assert.ok((await sibling("read", { path: paths[0] })).error);
	await assert.rejects(knowledgeOf(hidden, [b, a]), /sha256 mismatch/);
});

test("a bounded search can continue without losing the source filter", async () => {
	const documents = Array.from({ length: 26 }, (_, n) => ({ path: `notes/${n}.md`, text: "subject" }));
	const read = reader([
		{ ...sample, documents },
		{ ...sample, id: "design", documents },
	]);
	for (const kind of ["search", "list"]) {
		const filter = { source: "design", ...(kind === "search" ? { query: "subject" } : {}) };
		const first = await read(kind, filter);
		assert.equal(first.paths.length, 24);
		assert.equal(first.nextOffset, 24);
		assert.deepEqual(await read(kind, { ...filter, offset: first.nextOffset }), {
			paths: ["design/notes/24.md", "design/notes/25.md"],
		});
		assert.ok((await read(kind, { ...filter, offset: -1 })).error);
	}
});

test("unapproved, malformed or ambiguous pages fail closed; an export never follows a link", () => {
	const { folder } = machine();
	const source = repositoryWith({
		"vision.md": "Approved",
		"other.md": { link: "vision.md" },
		"broken.md": new Uint8Array([255]),
	});
	for (const path of ["other.md", "broken.md", "missing.md"]) {
		const manifest = JSON.stringify({ id: "test", revision: source.commit, documents: [{ path }] });
		assert.throws(() => exportLibrary(source.folder, manifest, folder));
	}
	assert.deepEqual(readdirSync(folder), []);
	for (const patch of [
		{ id: "../folder" },
		{ revision: "main" },
		{ revision: "0".repeat(40) },
		{ version: 2 },
		{ documents: [] },
		{ documents: [doc, { ...doc, path: "VISION.md" }] },
		{ documents: [doc, { ...doc, always: false }] },
		...["/vision.md", "../x.md", "a//b.md", "a/./b.md", "a\\b.md", "file.txt", "https://example.test/a.md"].map(
			(path) => ({ documents: [{ ...doc, path }] }),
		),
		...[{ always: 1 }, { text: "" }, { text: "bad\0text" }, { text: "\ud800" }, { unlisted: true }].map((p) => ({
			documents: [{ ...doc, ...p }],
		})),
	]) {
		assert.throws(() => libraryOf(JSON.stringify({ ...sample, ...patch })));
	}
	assert.throws(() => libraryOf(JSON.stringify(sample).replace('"street"', '"street","id":"street"')), /Duplicate/);
	assert.throws(() => libraryOf(JSON.stringify(sample), () => "other"), /Unknown/);
	assert.throws(() => libraryOf('{"private":"not a diagnostic"'), /^Error: Invalid knowledge JSON\.$/);
});

test("an incomplete set, an identity mismatch and aggregate startup or export overflow release no partial library", async () => {
	const { put, hidden } = machine();
	const first = { id: sample.id, sha256: put(sample) };
	await assert.rejects(knowledgeOf(hidden, [first, shared]), /design/);
	await assert.rejects(knowledgeOf(hidden, [{ ...first, id: "other" }]), /identity/);
	const heavy = { ...sample, documents: [{ ...doc, text: "é".repeat(2049) }] };
	assert.throws(() => initialKnowledge([heavy, { ...heavy, id: "two" }]), /8 KiB/);
	const large = (id: string) => ({
		id,
		sha256: put({ id, revision, documents: [{ path: "plan.md", text: "a".repeat(23000) }] }),
	});
	await assert.rejects(knowledgeOf(hidden, [large("one"), large("two"), large("three")]), /budget/);
	const read = reader([sample]);
	for (const path of ["vision.md", "../vision.md", "street/../street/vision.md", "street/not-selected.md", null]) {
		assert.ok((await read("read", { path })).error);
	}
	for (const input of [
		{},
		{ query: " " },
		{ query: 1 },
		{ query: "x".repeat(129) },
		{ query: "x", source: "missing" },
		{ query: "x", url: "other" },
	]) {
		assert.ok((await read("search", input)).error);
	}
});

test("machine approval is scoped to the full name and digest and never appears in settings without selection", () => {
	const { facts, configFile } = machine();
	const sandbox = sandboxChoiceOf({}, facts);
	const write = (knowledge: object) =>
		writeFileSync(configFile, JSON.stringify({ repositories: ["north/game", "guest/game"], knowledge }));
	write({ "north/game": [pin, shared] });
	const start = (repo: string) => sandboxForStart(sandbox, repo, configFile, facts);
	const first = start("north/game");
	assert.deepEqual(first.knowledgeGrants, [pin, shared]);
	assert.equal(start("guest/game").knowledgeGrants, undefined);
	assert.equal(missingPin([shared], first.knowledgeGrants), undefined);
	assert.equal(missingPin([shared, pin], [shared, { ...pin, sha256: "5".repeat(64) }]), pin);
	assert.ok(!textOfTheSandboxSettings(first).includes(pin.sha256));
	write({ "north/game": [shared] });
	assert.deepEqual(sandboxForStart({ ...first, knowledge: [pin] }, "north/game", configFile, facts), {
		...sandbox,
		knowledgeGrants: [shared],
	});
	write({ game: [pin] });
	assert.throws(() => start("north/game"), /Cannot confirm/);
	const fault = () => String(readMachineConfig({ path: configFile }, facts));
	writeFileSync(
		configFile,
		JSON.stringify({ repositories: ["north/game"], sandbox: "none", knowledge: { "north/game": [pin] } }),
	);
	assert.match(fault(), /needs a sandbox/);
	writeFileSync(configFile, '{"repositories":["north/game"],"knowledge":{},"knowledge":{}}');
	assert.match(fault(), /duplicate JSON/);
});

test("a proposal cannot substitute its library for the default branch pins or change the fixed prompt", () => {
	const pins = [pin, shared];
	const rulePath = ".github/limen.json";
	const { folder, commit } = repositoryWith({ [rulePath]: rule(pins), "AGENTS.md": "Local standard" });
	commitFiles(folder, { [rulePath]: rule([{ ...shared, id: "decoy" }]) });
	for (const role of ["builder", "reviewer"] as const) {
		const base = { repository: "north/game", defaultBranch: "main", commit };
		const read = fixedPromptOfTheRun(execOf("git"), folder, role, base);
		assert.ok("text" in read);
		assert.deepEqual(read.knowledge, pins);
		assert.match(read.text, /Local standard/);
		assert.ok(!read.text.includes(pin.sha256) && !read.text.includes(shared.sha256));
	}
	for (const value of [
		[],
		[pin, pin],
		[pin, { ...shared, sha256: pin.sha256 }],
		[{ ...pin, path: "override" }],
		"all",
		null,
	]) {
		const read = ruleOfFile(rule(value));
		assert.ok(read.problem);
		assert.equal(read.rule.merge, "owner");
	}
	assert.match(ruleOfFile(rule(pins).replace('"street"', '"street","id":"street"')).problem ?? "", /duplicate/);
});
