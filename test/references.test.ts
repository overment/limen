import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { snapshotsOf } from "../extension/references.ts";
import { sandboxPlanOf } from "../extension/sandbox-plan.ts";
import { readMachineConfig } from "../host/config.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { repositoriesOfEachTick, sandboxForStart } from "../host/settings.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const APP = "north/app";
const ENTRY = { id: "alpha", sha256: "a".repeat(64) };
const REFERENCES = { [APP]: [ENTRY] };

function fixture() {
	const home = realpathSync(tempFolderOfATest("limen-reference-"));
	const machine = { home, environment: {}, platform: "darwin" };
	const { configFile, appsFile } = limenPlacesOf(machine);
	const folder = join(dirname(appsFile), "references");
	mkdirSync(folder, { recursive: true });
	const sandbox = sandboxChoiceOf({}, machine);
	const write = (fields: object) => writeFileSync(configFile, JSON.stringify({ repositories: [APP], ...fields }));
	const read = () => readMachineConfig({ path: configFile }, machine);
	const put = (id: string, bytes: Buffer) => {
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		writeFileSync(join(folder, `${sha256}.md`), bytes);
		return { id, sha256 };
	};
	return { home, machine, configFile, folder, sandbox, read, write, put };
}

test("only an unambiguous grant to a listed full name can reach a sandbox", () => {
	const { write, read, configFile, machine } = fixture();
	const badLists = [
		[],
		[ENTRY, { ...ENTRY, sha256: "b".repeat(64) }],
		[ENTRY, { ...ENTRY, id: "second" }],
		[{ ...ENTRY, path: "/tmp/note" }],
		[{ ...ENTRY, text: "note" }],
		[{ id: "abc" }],
		[null],
		[{ ...ENTRY, sha256: ENTRY.sha256.toUpperCase() }],
		[{ ...ENTRY, sha256: "123" }],
		Array.from({ length: 9 }, (_, i) => ({ id: `id-${i}`, sha256: String(i).repeat(64) })),
		...["", "../id", "Hello", "a--b", "x_1", "a\n", "a".repeat(49)].map((id) => [{ ...ENTRY, id }]),
	];
	for (const references of [
		null,
		[],
		{},
		{ app: [ENTRY] },
		{ "north/api": [ENTRY] },
		{ ...REFERENCES, "NORTH/APP": [ENTRY] },
		...badLists.map((entries) => ({ [APP]: entries })),
	]) {
		write({ references });
		assert.match(String(read()), /references/, JSON.stringify(references));
	}
	const repeated = JSON.stringify(REFERENCES).replace('"alpha"', '"old", "\\u0069d": "alpha"');
	writeFileSync(configFile, `{"repositories":["${APP}"],"references":${repeated}}`);
	assert.match(String(read()), /duplicate JSON keys/);
	write({ references: REFERENCES, sandbox: "none" });
	assert.match(String(read()), /needs a sandbox/);
	write({ references: REFERENCES });
	assert.match(String(readMachineConfig({ path: configFile }, { ...machine, platform: "other" })), /needs a sandbox/);
});

test("even a held host checks grants afresh on replacement, invalid reload, removal and a change to the sandbox", () => {
	const { machine, configFile, sandbox, write, read } = fixture();
	write({ references: REFERENCES });
	const start = (choice = sandbox) => sandboxForStart(choice, APP, configFile, machine);
	const config = read();
	assert.ok(typeof config === "object", String(config));
	const lines: string[] = [];
	const tick = repositoriesOfEachTick(config, (line) => lines.push(line), machine);
	const original = start();
	assert.deepEqual(original.references, [ENTRY]);
	const next = { ...ENTRY, sha256: "b".repeat(64) };
	write({ references: { [APP]: [next] } });
	const replacement = start();
	assert.deepEqual(replacement.references, [next]);
	assert.deepEqual(tick(), [APP]);
	assert.deepEqual(lines, []);
	write({ references: REFERENCES, commandVariables: { MODE: "changed" } });
	assert.deepEqual(tick(), [APP]);
	assert.deepEqual(lines, ["config: not applied until a restart of the watch: a change of commandVariables."]);
	assert.deepEqual(start(replacement), original);
	assert.throws(() => start(sandboxChoiceOf({ sandbox: "none" }, machine)), /needs a sandbox/);
	write({ references: { [APP]: [] } });
	assert.deepEqual(tick(), [APP]);
	assert.throws(() => start(), /Cannot confirm/);
	writeFileSync(configFile, "{");
	assert.throws(() => start(), /Cannot confirm/);
	rmSync(configFile);
	assert.throws(() => start(), /Cannot confirm/);
	write({ repositories: ["tools/app"] });
	assert.throws(() => start(), /Cannot confirm/);
	write({});
	assert.deepEqual(start(original), sandbox);
	assert.deepEqual(original.references, [ENTRY]);
});

test("a run cannot supply its own grants through a linked or writable machine configuration", () => {
	const { home, machine, configFile, write, read } = fixture();
	write({ references: REFERENCES });
	const alias = join(home, "config-link");
	symlinkSync(configFile, alias);
	assert.match(String(readMachineConfig({ path: alias }, machine)), /no links/);
	const writable = join(home, "lab");
	mkdirSync(writable);
	const other = join(writable, "proposal");
	writeFileSync(other, JSON.stringify({ repositories: [APP], references: REFERENCES, writableFolders: [writable] }));
	assert.match(String(readMachineConfig({ path: other }, machine)), /outside/);
	linkSync(configFile, join(writable, "link"));
	assert.match(String(read()), /no links/);
});

test("a parent step cannot hide a link to a grant file in a writable folder", () => {
	const { home, machine, sandbox } = fixture();
	const lab = join(home, "lab");
	const sub = join(lab, "sub");
	mkdirSync(sub, { recursive: true });
	const link = join(home, "link");
	symlinkSync(sub, link);
	const config = { repositories: [APP, "guest/demo"], references: REFERENCES, writableFolders: [lab] };
	writeFileSync(join(lab, "config.json"), JSON.stringify(config));
	for (const file of [`${link}/../config.json`, `${link}//../config.json`]) {
		assert.match(String(readMachineConfig({ path: file }, machine)), /no links/);
		assert.throws(() => sandboxForStart(sandbox, APP, file, machine), /Cannot confirm/);
	}
});

test("the resolved shared folder cannot give an unrelated run write access to the grant file", () => {
	const { home, machine, sandbox } = fixture();
	const guest = "guest/demo";
	const custom = join(home, "custom");
	mkdirSync(custom);
	const file = join(custom, "config.json");
	writeFileSync(file, JSON.stringify({ repositories: [APP, guest], references: REFERENCES }));
	const start = () => sandboxForStart(sandbox, guest, file, machine);
	assert.equal(start().references, undefined);
	assert.ok(sandbox.shared);
	mkdirSync(dirname(sandbox.shared), { recursive: true });
	for (const target of [dirname(sandbox.shared), custom, join(home, "CUSTOM")].filter((path) => existsSync(path))) {
		symlinkSync(target, sandbox.shared);
		assert.match(String(readMachineConfig({ path: file }, machine)), /shared folder.*symbolic link/);
		assert.throws(start, /Cannot confirm/);
		rmSync(sandbox.shared);
	}
});

test("a linked runs folder cannot expose another run's receipt to a guest without a grant", () => {
	const { home, machine, configFile, write, read } = fixture();
	const guest = "guest/demo";
	const { runs } = limenPlacesOf(machine);
	const lab = join(home, "lab");
	const target = join(lab, "runs");
	mkdirSync(target, { recursive: true });
	mkdirSync(dirname(runs), { recursive: true });
	symlinkSync(target, runs);
	const config = { repositories: [APP, guest], references: REFERENCES };
	const start = (folder: string) =>
		sandboxForStart(sandboxChoiceOf({ writableFolders: [folder] }, machine), guest, configFile, machine);
	for (const folder of [lab, target, join(target, "other", "record")]) {
		write({ ...config, writableFolders: [folder] });
		assert.match(String(read()), /writableFolders.*runs folder/);
		write(config);
		assert.throws(() => start(folder), /writableFolders.*runs folder/);
	}
	const beside = `${target}-lab`;
	write({ ...config, writableFolders: [beside] });
	assert.equal(typeof read(), "object");
	assert.equal(start(beside).references, undefined);
});

test("an overlap at or around sources stops a grant and stops even an unrelated sandbox plan after a path changes", () => {
	const { home, folder, sandbox, write, read } = fixture();
	const tool = join(home, "tool");
	for (const readOnly of [folder, dirname(folder), join(folder, "child")]) {
		write({ references: REFERENCES, readOnlyFolders: [readOnly] });
		assert.match(String(read()), /overlaps/);
	}
	write({ references: REFERENCES, writableFolders: [folder] });
	assert.match(String(read()), /cannot open/);
	write({ references: REFERENCES, runsFolder: folder });
	assert.match(String(read()), /overlaps/);
	write({ references: REFERENCES, readOnlyFolders: [tool] });
	assert.equal(typeof read(), "object");
	symlinkSync(folder, tool);
	assert.match(String(read()), /overlaps/);
	const checkout = join(home, "work", "code");
	mkdirSync(checkout, { recursive: true });
	const plan = { ...sandbox, checkout, record: home, ownerHome: home, environment: {} };
	assert.throws(() => sandboxPlanOf({ ...plan, readOnly: [tool] }), /overlaps/);
	assert.throws(() => sandboxPlanOf({ ...plan, shared: join(folder, ".shared") }), /overlaps/);
	assert.throws(() => sandboxPlanOf({ ...plan, environment: { DEVELOPER_DIR: tool } }), /overlaps/);
});

test("the descriptor must be a regular file with one name and no link on any component", async () => {
	const { put, folder, sandbox } = fixture();
	const entry = put("one", Buffer.from("one"));
	const load = () => snapshotsOf(sandbox.hidden, [entry]);
	const original = join(folder, `${entry.sha256}.md`);
	const alias = join(folder, "alias");
	linkSync(original, alias);
	await assert.rejects(load(), /single regular file/);
	rmSync(original);
	symlinkSync(alias, original);
	await assert.rejects(load(), /symbolic link/);
	rmSync(original);
	mkdirSync(original);
	await assert.rejects(load(), /single regular file/);
	rmSync(original, { recursive: true });
	renameSync(alias, original);
	renameSync(folder, `${folder}-elsewhere`);
	symlinkSync(`${folder}-elsewhere`, folder);
	await assert.rejects(load(), /symbolic link/);
});

test("byte limits apply before decoding and to the whole set, even when every digest matches", async () => {
	const { put, sandbox } = fixture();
	const load = (...entries: ReturnType<typeof put>[]) => snapshotsOf(sandbox.hidden, entries);
	await assert.rejects(load(put("empty", Buffer.alloc(0))), /reference budget/);
	await assert.rejects(load(put("binary", Buffer.from([0]))), /UTF-8/);
	await assert.rejects(load(put("invalid", Buffer.from([0xff]))), /UTF-8/);
	await assert.rejects(load(put("large", Buffer.alloc(32769, "a"))), /reference budget/);
	const first = put("one", Buffer.from("é".repeat(16384)));
	const second = put("two", Buffer.alloc(32768, "b"));
	assert.equal((await load(first, second)).size, 2);
	await assert.rejects(load(first, second, put("three", Buffer.from("c"))), /reference budget/);
});
