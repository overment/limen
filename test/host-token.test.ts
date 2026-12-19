import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_DEFAULTS, engineEnvironment } from "../host/engine.ts";
import { execOf } from "../host/exec.ts";
import { TOKEN_VARIABLES, withTokens } from "../host/github-token.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { EXIT_WHEN_NO_BUILDER_APP_IS_STORED } from "../host/watch.ts";
import type { WriterParts } from "../host/writer.ts";
import { readOwnerToken } from "../machine/read-identity.ts";
import { commandWorld } from "./command-world.ts";
import { FAKE_TOKEN, failed } from "./fake-gh.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, watchWorld } from "./watch-world.ts";

const RUN = "alpha-7-builder-1";

test("the engine gets no token variable, also when the command has each of them", () => {
	const { folder } = createRunFolder(mkdtempSync(join(tmpdir(), "limen-token-")), RUN);
	const withEveryToken = Object.fromEntries(TOKEN_VARIABLES.map((name) => [name, `${name}-value`]));
	const choice = {
		binary: "pi",
		...ENGINE_DEFAULTS,
		bridge: { path: undefined, providers: [] },
		environment: { PATH: "/usr/bin", ...withEveryToken },
	};
	const variables = engineEnvironment(choice, { folder, role: "builder", name: RUN });
	assert.deepEqual(
		Object.keys(variables).filter((name) => name in withEveryToken),
		[],
	);
	assert.equal(variables.PATH, "/usr/bin");
});

test(
	"with no builder App stored, a run of one issue and limen watch print one line with the fix, and call nothing and write nothing",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const fixOf = (parts: WriterParts) => {
			const { appsFile, keys } = limenPlacesOf(parts);
			rmSync(appsFile);
			return `limen: ${appsFile} names no builder App, and Limen writes to GitHub only as its Apps. Run limen apps create --owner <login>, or copy ${appsFile} and the folder ${keys} from a machine that has the Apps.`;
		};
		const { world, lines, run, parts } = commandWorld();
		const runRefusal = fixOf(parts);
		assert.equal(await run(), EXIT_WHEN_NO_BUILDER_APP_IS_STORED);
		assert.deepEqual(lines, [runRefusal]);
		assert.deepEqual(world.github.calls, []);
		assert.deepEqual(world.github.comments, []);
		assert.deepEqual(readdirSync(world.runsRoot), []);
		const watching = watchWorld([ALPHA]);
		watching.writeConfig({ repositories: [ALPHA] });
		const watchRefusal = fixOf(watching.parts);
		assert.equal(await watching.watch(), EXIT_WHEN_NO_BUILDER_APP_IS_STORED);
		assert.deepEqual(watching.lines, [watchRefusal]);
		assert.deepEqual([watching.calls, watching.ticks], [[], []]);
	},
);

test("GH_TOKEN wins over GITHUB_TOKEN, and an empty variable counts as missing", () => {
	const neverCalled = () => failed("gh must not be called");
	assert.deepEqual(readOwnerToken({ GH_TOKEN: "first", GITHUB_TOKEN: "second" }, neverCalled), { token: "first" });
	assert.deepEqual(readOwnerToken({ GH_TOKEN: "", GITHUB_TOKEN: "second" }, neverCalled), { token: "second" });
	const fromGh = readOwnerToken({ GH_TOKEN: "" }, () => ({ status: 0, stdout: "from-gh\n", stderr: "" }));
	assert.deepEqual(fromGh, { token: "from-gh" });
});

test("the reason of a failed token read never holds what gh printed on standard output", () => {
	const problem = readOwnerToken({}, () => ({ status: 1, stdout: `${FAKE_TOKEN}\n`, stderr: "keychain timed out\n" }));
	assert.equal(
		problem,
		"No GitHub token: gh auth token failed (exit 1): keychain timed out. Run gh auth login, or set GH_TOKEN.",
	);
});

test("each call gets the token of its actor, a call that names no actor gets the token of the builder, and a call keeps its own variables", () => {
	const seen: unknown[] = [];
	const gh = withTokens(
		(call) => {
			seen.push([call.actor, call.environment]);
			return { status: 0, stdout: "", stderr: "" };
		},
		(actor) => `${actor}-token`,
	);
	gh({ argv: ["api", "user"], actor: "reviewer", environment: { GH_HOST: "github.com" } });
	gh({ argv: ["api", "user"] });
	assert.deepEqual(seen, [
		["reviewer", { GH_HOST: "github.com", GH_TOKEN: "reviewer-token" }],
		[undefined, { GH_TOKEN: "builder-token" }],
	]);
});

test("the real exec gives the variables of a call to that child process only", TEST_THAT_STARTS_PROCESSES, () => {
	const node = execOf(process.execPath);
	const argv = ["-e", "process.stdout.write(process.env.LIMEN_TEST_TOKEN ?? 'none')"];
	assert.equal(node({ argv, environment: { LIMEN_TEST_TOKEN: "child-only" } }).stdout, "child-only");
	assert.equal(process.env.LIMEN_TEST_TOKEN, undefined);
	assert.equal(node({ argv }).stdout, "none");
});
