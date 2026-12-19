import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { type Call, execOf } from "../host/exec.ts";
import { cloneUrlOf, prepareWorkspace } from "../host/workspace.ts";
import { branchHead } from "./fake-gh.ts";
import { hostWorld } from "./host-world.ts";
import { pushCommit } from "./project-repository.ts";
import { IDENTITY } from "./repository-templates.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const git = execOf("git");

function commitIn(world: ReturnType<typeof hostWorld>, code: string, file: string): string {
	writeFileSync(join(code, file), `${file}\n`);
	world.gitIn(code, "add", file);
	world.gitIn(code, ...IDENTITY, "commit", "-q", "-m", `Add ${file}`);
	return world.gitIn(code, "rev-parse", "HEAD");
}

test(
	"a new run clones the repository and creates run/<n> from the head of the default branch",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const code = join(world.base, "code");
		const workspace = prepareWorkspace({ git, cloneUrl: world.bare, localCopy: undefined }, code, "run/7");
		const main = world.gitIn(world.bare, "rev-parse", "main");
		assert.deepEqual(workspace, {
			branch: "run/7",
			defaultBranch: "main",
			base: main,
			head: main,
			branchExisted: false,
			remoteHeads: new Map([["main", main]]),
		});
		assert.equal(world.gitIn(code, "branch", "--show-current"), "run/7");
		assert.equal(world.gitIn(code, "rev-parse", "HEAD"), main);
		assert.equal(readFileSync(join(code, "README.md"), "utf8"), "# alpha\n");
		assert.equal(world.gitIn(code, "status", "--porcelain"), "");
		assert.equal(branchHead(world.bare, "run/7"), undefined);
	},
);

test(
	"a resumed builder and a reviewer check out only the pushed run branch when main has moved",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const first = join(world.base, "first");
		prepareWorkspace({ git, cloneUrl: world.bare, localCopy: undefined }, first, "run/7");
		commitIn(world, first, "hello.txt");
		const head = commitIn(world, first, "world.txt");
		world.gitIn(first, "push", "-q", "origin", "run/7");
		const base = pushCommit(world.bare, { "main-only.txt": "new on main\n" });
		const localCopy = { folder: join(world.base, "copy.git"), say: () => undefined };
		for (const role of ["builder", "reviewer"]) {
			const code = join(world.base, role);
			const beforeSwitch: { files: string[]; index: boolean }[] = [];
			const observe = (call: Call) => {
				if (call.argv[0] === "switch") {
					beforeSwitch.push({ files: readdirSync(code), index: existsSync(join(code, ".git", "index")) });
				}
				return git(call);
			};
			const source = { git: observe, cloneUrl: pathToFileURL(world.bare).href, localCopy };
			const identity = { name: role, email: `${role}@example.com` };
			const workspace = prepareWorkspace(source, code, "run/7", identity);
			assert.deepEqual(beforeSwitch, [{ files: [".git"], index: false }]);
			assert.equal(workspace.branchExisted, true);
			assert.equal(workspace.base, base);
			assert.equal(workspace.head, head);
			assert.deepEqual(Object.fromEntries(workspace.remoteHeads), { main: base, "run/7": head });
			assert.equal(existsSync(join(code, ".git", "objects", "info", "alternates")), false);
			assert.equal(world.gitIn(code, "config", "--local", "user.name"), role);
			assert.equal(world.gitIn(code, "branch", "--show-current"), "run/7");
			assert.equal(world.gitIn(code, "rev-parse", "HEAD"), head);
			assert.equal(world.gitIn(code, "status", "--porcelain"), "");
			assert.equal(readFileSync(join(code, "world.txt"), "utf8"), "world.txt\n");
			writeFileSync(join(code, "world.txt"), role);
		}
		assert.equal(readFileSync(join(world.base, "builder", "world.txt"), "utf8"), "builder");
	},
);

test(
	"the workspace sets no Git identity in the clone, and a clone that fails or that has no default branch stops with the reason",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const code = join(world.base, "code");
		prepareWorkspace({ git, cloneUrl: world.bare, localCopy: undefined }, code, "run/7");
		assert.equal(git({ argv: ["config", "--local", "--get", "user.name"], cwd: code }).status, 1);
		assert.throws(
			() =>
				prepareWorkspace(
					{ git, cloneUrl: join(world.base, "missing.git"), localCopy: undefined },
					join(world.base, "x"),
					"run/7",
				),
			/git clone failed/,
		);
		const empty = join(world.base, "empty.git");
		world.gitIn(world.base, "init", "-q", "--bare", empty);
		assert.throws(
			() => prepareWorkspace({ git, cloneUrl: empty, localCopy: undefined }, join(world.base, "y"), "run/7"),
			/The clone has no default branch: refs\/remotes\/origin\/HEAD names no branch of origin\./,
		);
		assert.equal(cloneUrlOf("octo/alpha"), "https://github.com/octo/alpha.git");
	},
);
