import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ruleOfFile } from "../github/repository-rule.ts";
import { type Observation, type WorkspaceFacts, workspaceCompatibility } from "../machine/workspace-compatibility.ts";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const present = (value: unknown) => ({ state: "present", text: JSON.stringify(value) }) as const;
const declaration = (...capabilities: unknown[]) => present({ schema: 1, capabilities });
const scope = { repository: "github-701", trust: "team-3" };
const file = (path: string, contents = `contents of ${path}`) =>
	({ path, kind: "regular", sha256: digest(contents) }) as const;
const treeOf = (files: Observation["files"]) => {
	const sorted = files.toSorted((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
	return digest(JSON.stringify(sorted.map(({ path, kind, sha256 }) => [path, kind, sha256])));
};
const loom = {
	name: "loom-4",
	required: true,
	inputs: ["Loom.toml", "Loom.lock", "fixes/io.patch", "members/ui/Loom.toml", "workspace.map", ".loom/build"],
};
const ink = { name: "ink-press", required: true, inputs: ["book/fonts.list", "plates.lock", "press.settings"] };
const loomProfile = { os: "linux", arch: "arm64", toolchain: "loom-4.1", runtimeAbi: "warp-7", sandbox: "box-3" };
const inkProfile = { os: "darwin", arch: "x64", toolchain: "ink-2", runtimeAbi: "type-9", sandbox: "print-5" };
const grant = {
	...scope,
	revision: "g1",
	use: true,
	provision: true,
	recipe: "weave-2",
	product: "dependencies",
	profile: loomProfile,
} as const;
const loomFiles = loom.inputs.map((path) => file(path));
const candidateTree = treeOf([...loomFiles, file("main.loom")]);
const observation = {
	profile: loomProfile,
	tree: candidateTree,
	recipe: grant.recipe,
	coverage: "complete",
	files: loomFiles,
	snapshot: { state: "missing" },
} as const;
const facts: WorkspaceFacts = {
	defaultBranch: declaration(loom),
	mode: "no-install",
	scope,
	candidateTree,
	grants: new Map([[loom.name, grant]]),
	observations: new Map([[loom.name, observation]]),
};
const decide = (changes: Partial<WorkspaceFacts> = {}) => workspaceCompatibility({ ...facts, ...changes });
function result(changes: Partial<WorkspaceFacts> = {}) {
	const decision = decide(changes);
	assert.ok("capabilities" in decision);
	const first = decision.capabilities[0];
	assert.ok(first);
	return first;
}
function keyOf(changes: Partial<WorkspaceFacts> = {}) {
	const { key } = result(changes);
	assert.ok(key);
	return key;
}
const observed = (changes: Partial<Observation>) => ({
	observations: new Map([[loom.name, { ...observation, ...changes }]]),
});
const verified = (key: string) => ({ state: "verified", key }) as const;

test("no declaration keeps the old contract, unlike an unknown read, unknown schema or invalid declaration", () => {
	assert.deepEqual(decide({ defaultBranch: { state: "missing" } }), { state: "missing" });
	assert.equal(decide({ defaultBranch: { state: "unknown" } }).state, "unknown");
	assert.equal(decide({ defaultBranch: present({ schema: 2, capabilities: [loom] }) }).state, "unknown");
	assert.equal(decide({ defaultBranch: { state: "present", text: "{" } }).state, "invalid");
	assert.ok(ruleOfFile(JSON.stringify({ workspace: { schema: 1, capabilities: [loom] } })).problem);
});

test("only opaque names, required flags and bounded exact paths, never commands, secrets or grants", () => {
	const paths = [
		"",
		"/opt/tool",
		"C:/tool",
		"..",
		"./a",
		"a/../b",
		"a//b",
		"a/",
		"a\\b",
		"a\nb",
		"**/*",
		".git/config",
		"a".repeat(257),
	];
	for (const defaultBranch of [
		present(null),
		present({}),
		{ state: "present" as const, text: declaration(loom).text.padEnd(65537) },
		present({ schema: 1, capabilities: [loom], shell: "anything" }),
		declaration(),
		declaration(loom, loom),
		declaration({ ...loom, required: "yes" }),
		declaration({ ...loom, name: "run --tool" }),
		declaration({ ...loom, use: true }),
		declaration({ ...loom, secret: "not a secret" }),
		declaration({ ...loom, command: ["run"] }),
		declaration({ ...loom, inputs: [] }),
		declaration({ ...loom, inputs: ["a", "A"] }),
		declaration({ ...loom, inputs: ["a", "a/b"] }),
		declaration({ ...loom, inputs: Array.from({ length: 65 }, (_, i) => `f${i}`) }),
		declaration(...Array.from({ length: 17 }, (_, i) => ({ ...loom, name: `loom${i}` }))),
		...paths.map((path) => declaration({ ...loom, inputs: [path] })),
	]) {
		assert.equal(decide({ defaultBranch }).state, "invalid", defaultBranch.text);
	}
});

test("a second toolchain needs its own observation and permission; an unavailable optional one does not block", () => {
	const press = { ...grant, recipe: "print-5", profile: inkProfile };
	const files = ink.inputs.map((path) => file(path));
	const plates = { ...observation, recipe: press.recipe, profile: inkProfile, files, tree: treeOf(files) };
	const book: WorkspaceFacts = {
		...facts,
		candidateTree: plates.tree,
		defaultBranch: declaration(ink),
		grants: new Map([[ink.name, press]]),
		observations: new Map([[ink.name, plates]]),
	};
	const printed = { ...plates, snapshot: verified(keyOf(book)) };
	const ready = { ...book, observations: new Map([[ink.name, printed]]) };
	assert.equal(decide(ready).state, "compatible");
	assert.equal(result({ ...ready, grants: new Map() }).reason, "not-granted");
	assert.equal(result({ ...ready, observations: new Map() }).reason, "unknown-capability");
	assert.equal(result({ ...ready, observations: new Map([[ink.name, "missing"]]) }).reason, "missing-capability");
	assert.equal(decide({ ...ready, defaultBranch: declaration(ink, loom) }).state, "unavailable");
	const optional = decide({ ...ready, defaultBranch: declaration(ink, { ...loom, required: false }) });
	assert.equal(optional.state, "compatible");
	assert.equal(optional.capabilities[1]?.reason, "not-granted");
});

test("no-install requires permitted use and verified provenance, never permission to provision", () => {
	const key = keyOf();
	const prepared = observed({ snapshot: verified(key) });
	assert.equal(decide(prepared).state, "compatible");
	assert.equal(result().reason, "missing-snapshot");
	assert.equal(decide().state, "unavailable");
	assert.equal(result().mayProvision, false);
	assert.equal(result({ mode: "allow-install" }).mayProvision, true);
	assert.equal(decide({ mode: "allow-install" }).state, "unavailable");
	assert.equal(result(observed({ snapshot: { state: "unverified", key } })).reason, "unverified-snapshot");
	const useOnly = { grants: new Map([[loom.name, { ...grant, provision: false }]]) };
	assert.equal(result({ ...useOnly, mode: "allow-install" }).mayProvision, false);
	assert.equal(decide({ ...useOnly, ...observed({ snapshot: verified(keyOf(useOnly)) }) }).state, "compatible");
	const provisionOnly = { grants: new Map([[loom.name, { ...grant, use: false }]]) };
	const denied = { ...provisionOnly, ...observed({ snapshot: verified(keyOf(provisionOnly)) }) };
	assert.equal(decide(denied).state, "unavailable");
	assert.equal(result({ ...denied, mode: "allow-install" }).mayProvision, true);
});

test("identity is canonical, scoped and sensitive to every qualified environment and grant field", () => {
	const key = keyOf();
	assert.equal(key, "0b665dd75d96771e5fefa0b6f3c1057d8fb0cde4bd68f53bd073fa3923ed3fce");
	const snapshot = verified(key);
	const reordered = {
		...observed({ files: observation.files.toReversed(), snapshot }),
		defaultBranch: declaration({ inputs: loom.inputs.toReversed(), required: true, name: loom.name }),
	};
	assert.equal(keyOf(reordered), key);
	assert.equal(decide(reordered).state, "compatible");
	for (const change of [{ repository: "github-702" }, { trust: "team-4" }]) {
		const other = { ...scope, ...change };
		assert.equal(decide({ ...observed({ snapshot }), scope: other }).state, "unavailable");
		assert.notEqual(keyOf({ scope: other, grants: new Map([[loom.name, { ...grant, ...other }]]) }), key);
	}
	for (const change of [{ revision: "g2" }, { use: false }, { provision: false }, { recipe: "weave-3" }]) {
		const changed = { ...grant, ...change };
		assert.notEqual(keyOf({ grants: new Map([[loom.name, changed]]), ...observed({ recipe: changed.recipe }) }), key);
	}
	for (const field of Object.keys(loomProfile)) {
		const profile = { ...loomProfile, [field]: "different" };
		assert.equal(result(observed({ profile, snapshot })).reason, "incompatible");
		assert.notEqual(keyOf({ grants: new Map([[loom.name, { ...grant, profile }]]), ...observed({ profile }) }), key);
	}
});

test("the candidate supplies bytes, not policy: a change to any input or its path or mode invalidates reuse", () => {
	const snapshot = verified(keyOf());
	const files = observation.files;
	const candidatePolicy = declaration({ ...loom, required: false, inputs: loom.inputs.slice(1) });
	const withoutManifest = files.slice(1);
	const tree = treeOf([...withoutManifest, file("workspace.json", candidatePolicy.text)]);
	const candidate = observed({ tree, files: withoutManifest, snapshot });
	assert.equal(decide({ ...candidate, candidateTree: tree }).state, "unavailable");
	for (const input of files) {
		const changed = files.map((item) => (item === input ? { ...item, sha256: digest("changed") } : item));
		const changedTree = treeOf([...changed, file("main.loom")]);
		const edit = observed({ tree: changedTree, files: changed, snapshot });
		assert.equal(result({ ...edit, candidateTree: changedTree }).reason, "stale-snapshot", input.path);
	}
	const renamed = loom.inputs.map((path) => `new/${path}`);
	assert.equal(
		decide({
			defaultBranch: declaration({ ...loom, inputs: renamed }),
			...observed({ files: files.map((item) => ({ ...item, path: `new/${item.path}` })), snapshot }),
		}).state,
		"unavailable",
	);
	assert.equal(
		result(observed({ files: files.map((item) => ({ ...item, kind: "executable" })), snapshot })).reason,
		"stale-snapshot",
	);
});

test("missing, escaped, extra, unbounded and stale input evidence gives no key, even with a matching snapshot", () => {
	const snapshot = verified(keyOf());
	const files = observation.files;
	for (const change of [
		{ files: files.slice(1) },
		{ files: [...files, file("extra.lock")] },
		{ files: [file("../outside"), ...files.slice(1)] },
		{ files: [file("Loom.lock"), ...files.slice(1)] },
		{ files: files.map((item) => ({ ...item, kind: "unsafe" as const })) },
		{ files: files.map((item) => ({ ...item, sha256: "" })) },
		{ coverage: "unknown" },
		{ coverage: "unbounded" },
		{ tree: digest("default branch") },
		{ recipe: "old" },
	] satisfies Partial<Observation>[]) {
		const changes = observed({ ...change, snapshot });
		assert.equal(decide(changes).state, "unavailable");
		assert.equal(result(changes).key, undefined);
		assert.equal(result({ ...changes, mode: "allow-install" }).mayProvision, false);
	}
});

test("a source-only edit can reuse closed dependencies but not a build of the old source", () => {
	const tree = treeOf([...loomFiles, file("main.loom", "edited source")]);
	const edit = (key: string) => ({ candidateTree: tree, ...observed({ tree, snapshot: verified(key) }) });
	assert.equal(decide(edit(keyOf())).state, "compatible");
	const build = { grants: new Map([[loom.name, { ...grant, product: "build" as const }]]) };
	const built = keyOf(build);
	assert.notEqual(built, keyOf());
	assert.equal(decide({ ...build, ...observed({ snapshot: verified(built) }) }).state, "compatible");
	assert.equal(decide({ ...build, ...edit(built) }).state, "unavailable");
});

test("a scoped input and a whole group require a complete, bounded candidate pin and distinct path spellings", () => {
	const patch = "patches/@ink.patch";
	const group = "copies";
	const policy = { ...loom, inputs: [patch], group };
	const files = [file(patch), ...Array.from({ length: 191 }, (_, i) => file(`${group}/@ink/${i}`))];
	const tree = treeOf(files);
	function grouped(rows: Observation["files"], pin = treeOf(rows), folder = group) {
		return result({
			defaultBranch: declaration({ ...policy, group: folder }),
			candidateTree: pin,
			...observed({ files: rows, tree: pin }),
		});
	}
	const key = grouped(files).key;
	assert.ok(key);
	assert.equal(grouped(files.toReversed()).key, key);
	assert.notEqual(grouped(files, tree, "copies/@ink").key, key);
	assert.equal(grouped(files.slice(0, -1), tree).reason, "unverified-inputs");
	assert.equal(grouped([...files, file("copies/new")], tree).reason, "unverified-inputs");
	for (const rows of [
		[file(patch)],
		files.slice(1),
		[...files, file("outside")],
		[...files, file("copies/@INK/extra")],
		[...files, file("copies/@ink/1")],
		[...files, file("copies/.Git/a")],
	]) {
		assert.equal(grouped(rows).reason, "unverified-inputs");
	}
	const overflow = grouped([...files, ...Array.from({ length: 65 }, (_, i) => file(`copies/new/${i}`))]);
	assert.equal(overflow.reason, "input-limit");
	assert.equal(overflow.key, undefined);
	assert.equal(overflow.mayProvision, false);
	for (const group of ["", "../group", ".git", "patches", patch, "PATCHES/other", false]) {
		assert.equal(decide({ defaultBranch: declaration({ ...policy, group }) }).state, "invalid");
	}
});
