import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { type Call, execOf } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { hiddenFoldersOf } from "../host/sandbox-choice.ts";
import { type Sharing, sharingOn } from "../host/shared-objects.ts";
import { cloneOf, localCopyFolderOf, prepareWorkspace } from "../host/workspace.ts";
import { hostWorld } from "./host-world.ts";
import { pushCommit } from "./project-repository.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const here = sharingOn(process.platform);
const BYTES_OF_A_FILE_THAT_FILLS_THE_PACK = 200_000;
const SHARED = /, with its objects shared on the disk\.$/;

const copiesFilesWithAnyDisk: Sharing = {
	whyNot: () => undefined,
	take: (git, copy, to) => {
		const objects = join(to, ".git", "objects");
		cpSync(join(copy, "objects"), objects, { recursive: true });
		rmSync(join(objects, "info", "alternates"));
		const answer = git({ argv: ["fsck", "--connectivity-only", "--no-dangling", "--no-progress"], cwd: to });
		if (answer.status !== 0) {
			throw new Error(`git fsck failed: ${answer.stderr.split("\n")[0]}`);
		}
	},
};

function sharingWorld(sharing: Sharing) {
	const world = hostWorld();
	const folder = localCopyFolderOf(join(world.base, "copies"), "Octo/Alpha");
	const lines: string[] = [];
	const calls: string[][] = [];
	const git = (call: Call) => {
		calls.push([...call.argv]);
		return execOf("git")(call);
	};
	const localCopy = { folder, say: (line: string) => lines.push(line), sharing };
	const cloneUrl = `file://${world.bare}`;
	const source = { git, cloneUrl, localCopy };
	const clone = (name: string, options: readonly string[] = []) => {
		const to = join(world.base, name);
		cloneOf(source, options, to);
		return to;
	};
	return { world, folder, lines, calls, source, clone };
}

const filesOf = (folder: string) =>
	readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
const bytesOf = (folder: string) => new Map(filesOf(folder).map((path) => [path, readFileSync(path).toString("hex")]));

function damageEachObject(clone: string): void {
	for (const path of filesOf(join(clone, ".git", "objects"))) {
		chmodSync(path, 0o600);
		writeFileSync(path, "damaged\n");
	}
}

function loseTheObject(folder: string, id: string): void {
	const packs = join(folder, "objects", "pack");
	const contents = readdirSync(packs)
		.filter((name) => name.endsWith(".pack"))
		.map((name) => readFileSync(join(packs, name)));
	rmSync(packs, { recursive: true });
	for (const input of contents) {
		execFileSync("git", ["unpack-objects", "-q"], { cwd: folder, env: withoutLocalGitVariables(), input });
	}
	rmSync(join(folder, "objects", id.slice(0, 2), id.slice(2)));
}

for (const [name, sharing] of [
	["a plain copy of the files", copiesFilesWithAnyDisk],
	["the clone of files of this platform", here],
] as const) {
	test(
		`with ${name}, a run that damages its objects harms neither the local copy nor another run, and has no link to the copy`,
		TEST_THAT_STARTS_PROCESSES,
		(t) => {
			const { world, folder, lines, clone } = sharingWorld(sharing);
			const first = clone("first");
			const whyNot = sharing.whyNot(folder, first);
			if (whyNot) {
				assert.match(lines[0] ?? "", /, with a whole copy of its objects, because the disk cannot clone files\.$/);
				t.skip(whyNot);
				return;
			}
			const second = clone("second");
			assert.equal(lines.length, 2);
			for (const line of lines) {
				assert.match(line, SHARED);
			}
			assert.equal(existsSync(join(first, ".git", "objects", "info", "alternates")), false);
			const before = bytesOf(folder);
			damageEachObject(first);
			assert.deepEqual(bytesOf(folder), before);
			rmSync(folder, { recursive: true });
			assert.equal(world.gitIn(second, "fsck", "--no-dangling"), "");
			assert.equal(world.gitIn(second, "rev-parse", "HEAD"), world.gitIn(world.bare, "rev-parse", "main"));
		},
	);
}

test(
	"sharing that fails half way leaves no part of it: the clone is made again with a whole copy, and the log says why",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const failsHalfWay: Sharing = {
			whyNot: () => undefined,
			take: (_git, _copy, to) => {
				writeFileSync(join(to, ".git", "objects", "half"), "half\n");
				throw new Error("the disk is full");
			},
		};
		const { world, folder, lines, clone } = sharingWorld(failsHalfWay);
		const to = clone("code");
		assert.deepEqual(lines, [
			`The local copy ${folder} gave the project to ${to} after a build of the copy with git clone --bare, with a whole copy of its objects, because the disk is full.`,
		]);
		assert.equal(existsSync(join(to, ".git", "objects", "half")), false);
		assert.equal(existsSync(join(to, ".git", "objects", "info", "alternates")), false);
		assert.equal(world.gitIn(to, "fsck", "--no-dangling"), "");
	},
);

test(
	"a local copy that lost an object is found before a run gets it, and is built again",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { world, folder, lines, clone } = sharingWorld(copiesFilesWithAnyDisk);
		clone("first");
		lines.length = 0;
		loseTheObject(folder, world.gitIn(folder, "rev-parse", "main:README.md"));
		const to = clone("second", ["--no-checkout"]);
		assert.match(lines.at(-1) ?? "", / after a build of the copy with git clone --bare, with its objects shared/);
		assert.equal(world.gitIn(to, "fsck", "--no-dangling"), "");
		assert.equal(world.gitIn(folder, "fsck", "--no-dangling"), "");
	},
);

test("a damaged pack of the local copy reaches no run: the copy is built again", TEST_THAT_STARTS_PROCESSES, (t) => {
	const { world, folder, lines, clone } = sharingWorld(here);
	const text = randomBytes(BYTES_OF_A_FILE_THAT_FILLS_THE_PACK).toString("hex");
	pushCommit(world.bare, { "most-of-the-pack.txt": text });
	const first = clone("first");
	const whyNot = here.whyNot(folder, first);
	if (whyNot) {
		t.skip(whyNot);
		return;
	}
	lines.length = 0;
	const pack = filesOf(join(folder, "objects", "pack")).find((path) => path.endsWith(".pack")) ?? "";
	const bytes = readFileSync(pack);
	const middle = Math.floor(bytes.length / 2);
	bytes.writeUInt8(bytes.readUInt8(middle) ^ 1, middle);
	chmodSync(pack, 0o600);
	writeFileSync(pack, bytes);
	const to = clone("second", ["--no-checkout"]);
	assert.match(lines.at(-1) ?? "", / after a build of the copy with git clone --bare, with its objects shared/);
	assert.equal(world.gitIn(to, "fsck", "--no-dangling"), "");
	assert.equal(world.gitIn(folder, "fsck", "--no-dangling"), "");
});

test(
	"a workspace with shared objects has the branches, the remote and the settings of a clone, and Git never repacks it by itself",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { world, source } = sharingWorld(copiesFilesWithAnyDisk);
		const earlier = pushCommit(world.bare, { "earlier.txt": "earlier\n" }, "run/7");
		const code = join(world.base, "code");
		const workspace = prepareWorkspace(source, code, "run/7");
		assert.deepEqual([workspace.branchExisted, workspace.head], [true, earlier]);
		assert.equal(world.gitIn(code, "remote", "get-url", "origin"), source.cloneUrl);
		assert.equal(world.gitIn(code, "status", "--porcelain"), "");
		assert.equal(world.gitIn(code, "config", "--local", "gc.auto"), "0");
		assert.equal(world.gitIn(code, "config", "--local", "maintenance.auto"), "false");
	},
);

test("a platform with no known clone of files keeps the whole copy", () => {
	assert.equal(sharingOn("aix").whyNot("/copy", "/run/code"), "Limen knows no clone of files on aix");
});

test("the local copies are in the runs folder, on the volume of the runs, where the sandbox hides them from a run", () => {
	for (const runsFolder of [undefined, "/Volumes/Work/runs"]) {
		const { localCopies, runs } = limenPlacesOf({ home: "/h", environment: {}, runsFolder });
		assert.equal(dirname(localCopies), runs);
		const hidden = hiddenFoldersOf({ platform: "darwin", home: "/h" }, runsFolder);
		assert.ok(
			hidden.some((folder) => localCopies.startsWith(`${folder}/`)),
			localCopies,
		);
	}
});
