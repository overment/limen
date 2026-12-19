import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readMachineConfig } from "../host/config.ts";
import { type ConfigChange, changeConfig } from "../machine/config-write.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const MAC = { platform: "darwin", home: "/home/someone" };
const LINUX = { platform: "linux", home: "/home/someone" };

function folderWithConfig(content?: string) {
	const folder = tempFolderOfATest("limen-config-write-");
	const file = join(folder, "settings", "config.json");
	if (content !== undefined) {
		writeFileSync(join(folder, "config.json"), content);
		return { folder, file: join(folder, "config.json") };
	}
	return { folder, file };
}

const changeOf = (file: string, change: ConfigChange) => changeConfig(file, change, MAC);

test("an absent file is an empty configuration: adding a repository creates its folder and a file that the read accepts, written with tabs", () => {
	const { file } = folderWithConfig();
	const written = changeOf(file, { kind: "add-repository", repository: "octo/alpha" });
	assert.ok("config" in written, JSON.stringify(written));
	assert.equal(written.changed, true);
	assert.equal(readFileSync(file, "utf8"), '{\n\t"repositories": [\n\t\t"octo/alpha"\n\t]\n}\n');
	const read = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof read !== "string", String(read));
	assert.deepEqual(read.repositories, ["octo/alpha"]);
});

test("a change keeps every other field and its order, and sets a field one level down", () => {
	const { file } = folderWithConfig(
		'{\n\t"machine": "m1",\n\t"repositories": ["octo/alpha", "Octo/Beta"],\n\t"engine": {"thinking": "low"}\n}\n',
	);
	assert.ok("config" in changeOf(file, { kind: "set", field: "engine.model", value: "claude-opus-5-5" }));
	assert.ok("config" in changeOf(file, { kind: "set", field: "limits", value: { tickMs: 30000 } }));
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		machine: "m1",
		repositories: ["octo/alpha", "Octo/Beta"],
		engine: { thinking: "low", model: "claude-opus-5-5" },
		limits: { tickMs: 30000 },
	});
});

test("a change that gives no new content writes nothing", () => {
	const content = '{"repositories": ["octo/alpha"]}';
	const { file } = folderWithConfig(content);
	const written = changeOf(file, { kind: "add-repository", repository: "OCTO/alpha" });
	assert.ok("config" in written && !written.changed, JSON.stringify(written));
	assert.equal(readFileSync(file, "utf8"), content);
});

test("a change that the read would refuse is refused with the reason of the read, and the file stays byte for byte", () => {
	const content = '{"repositories": ["octo/alpha"], "machine": "m1"}\n';
	const { folder, file } = folderWithConfig(content);
	const refusals: [ConfigChange, string][] = [
		[{ kind: "set", field: "machine", value: "m 1" }, 'the field "machine" must be text of the form'],
		[{ kind: "set", field: "limits.tickMs", value: 0 }, 'the field "limits.tickMs" must be a whole number above 0'],
		[{ kind: "set", field: "colour", value: "red" }, 'the field "colour" is not known; the known fields are'],
		[{ kind: "set", field: "engine.model.name", value: "x" }, 'the field "engine.model.name" is not a field'],
		[{ kind: "set", field: "machine.name", value: "x" }, 'the field "machine" is not an object'],
		[{ kind: "add-repository", repository: "not a name" }, 'the field "repositories[1]" must be text of the form'],
	];
	for (const [change, reason] of refusals) {
		const written = changeOf(file, change);
		assert.ok(
			"refused" in written && written.refused.includes(reason),
			`${JSON.stringify(change)}: ${JSON.stringify(written)}`,
		);
		assert.ok("refused" in written && written.refused.endsWith("The file stays as it is."), JSON.stringify(written));
	}
	const sandboxOnLinux = changeConfig(file, { kind: "set", field: "sandbox", value: "sandbox-exec" }, LINUX);
	assert.ok("refused" in sandboxOnLinux && sandboxOnLinux.refused.includes("which needs macOS"));
	assert.equal(readFileSync(file, "utf8"), content);
	assert.deepEqual(readdirSync(folder), ["config.json"], "no temp file is left behind");
});

test("a file that is not JSON, or not one object, is never overwritten; with no repositories even a valid field is refused", () => {
	for (const content of ["{ not json", "[1, 2]"]) {
		const { file } = folderWithConfig(content);
		const written = changeOf(file, { kind: "add-repository", repository: "octo/alpha" });
		assert.ok("refused" in written && written.refused.endsWith("It stays as it is."), JSON.stringify(written));
		assert.equal(readFileSync(file, "utf8"), content);
	}
	const { folder, file } = folderWithConfig();
	const written = changeOf(file, { kind: "set", field: "machine", value: "m1" });
	assert.ok("refused" in written && written.refused.includes('the field "repositories" must be a list'));
	assert.deepEqual(readdirSync(folder), [], "nothing is created for a refused change");
});

test("a list of changes is one write: a new file gets its fields and its first repository at once, checked once, and one refused change writes none of them", () => {
	const { file } = folderWithConfig();
	const sets: ConfigChange[] = [
		{ kind: "set", field: "machine", value: "studio" },
		{ kind: "set", field: "engine", value: { provider: "openai", model: "gpt-x", thinking: "low" } },
	];
	assert.ok("refused" in changeConfig(file, sets, MAC), "with no repository the file would be refused");
	const written = changeConfig(file, [...sets, { kind: "add-repository", repository: "octo/alpha" }], MAC);
	assert.ok("config" in written, JSON.stringify(written));
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		machine: "studio",
		engine: { provider: "openai", model: "gpt-x", thinking: "low" },
		repositories: ["octo/alpha"],
	});
	const before = readFileSync(file, "utf8");
	const oneWrong = changeConfig(
		file,
		[
			{ kind: "set", field: "machine", value: "m2" },
			{ kind: "set", field: "places", value: [] },
		],
		MAC,
	);
	assert.ok("refused" in oneWrong);
	assert.equal(readFileSync(file, "utf8"), before);
});
