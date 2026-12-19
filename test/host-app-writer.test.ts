import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { botUserOf } from "../apps/token.ts";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { readIssue } from "../github/read.ts";
import type { Exec } from "../host/exec.ts";
import { TOKEN_VARIABLES, withTokens } from "../host/github-token.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { EXIT_WHEN_NO_BUILDER_APP_IS_STORED } from "../host/watch.ts";
import { writerFor } from "../host/writer.ts";
import { appCommandWorld, BUILDER, BUILDER_EMAIL, REVIEWER } from "./app-command-world.ts";
import { filesUnder } from "./command-world.ts";
import { FAKE_TOKEN, OWNER } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { REPOSITORY } from "./host-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { sourceFilesIn } from "./source-files.ts";

const RUN = "alpha-7-builder-1";
const MINUTE_MS = 60_000;
const LONGER_THAN_THIS_TEST_ON_ITS_CLOCK_MS = 1000 * 24 * 60 * MINUTE_MS;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const api = await fakeGitHubOfThisFile();
const asTheOwner = (exec: Exec) => withTokens(exec, () => FAKE_TOKEN);

const gitOf = (folder: string, ...argv: string[]) =>
	execFileSync("git", argv, { cwd: folder, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();

test(
	"with the builder App stored and installed, each gh and git call of a run uses its token, also when gh has no login, GitHub shows the bot as the author of each write and commit, and the engine gets no token",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = appCommandWorld(api, { reviewer: true });
		const { github, runsRoot, folderOf, bare } = world.world;
		const tokenOfTheOwner = github.token;
		github.token = undefined;
		assert.equal(await world.run(), 0);
		github.token = tokenOfTheOwner;
		assert.equal(
			world.lines[0],
			`Writes to GitHub as ${BUILDER.login}, the builder App, and reviews as ${REVIEWER.login}.`,
		);
		assert.ok(world.lines.includes(`published ${RUN}: ready`), world.lines.join("\n"));
		const builderTokens = new Set(world.issued.filter((each) => each.appId === BUILDER.id).map((each) => each.token));
		const tokensOf = (kind: string) =>
			world.used.filter((each) => each.kind === kind).map((each) => each.call.environment?.GH_TOKEN);
		assert.ok(tokensOf("gh").length > 10 && tokensOf("git").length > 3, world.lines.join("\n"));
		assert.deepEqual(
			[...tokensOf("gh"), ...tokensOf("git")].filter((token) => token === undefined || !builderTokens.has(token)),
			[],
		);
		assert.deepEqual(
			world.used.filter((each) => ["auth token", "api user"].includes(each.call.argv.join(" "))),
			[],
		);
		const gitCalls = world.used.filter((each) => each.kind === "git");
		assert.deepEqual(
			gitCalls.filter((each) => each.call.environment?.GIT_CONFIG_KEY_1 !== "credential.https://github.com.helper"),
			[],
			"each git call names the helper that answers with its token",
		);
		assert.deepEqual([...new Set(github.comments.map((comment) => comment.user.login))], [BUILDER.login]);
		const [pullRequest] = github.pullRequests;
		assert.deepEqual([pullRequest?.author, pullRequest?.commentAuthors], [BUILDER.login, [BUILDER.login]]);
		const marks = (author: string) =>
			readIssue(asTheOwner(github.exec), REPOSITORY, 7, author).view.runs.map((mark) => mark.state);
		assert.deepEqual([marks(BUILDER.login), marks(OWNER.login)], [["ended"], []]);
		const commit = gitOf(bare, "log", "-1", "--format=%an <%ae>|%cn <%ce>", "run/7");
		const bot = `${BUILDER.login} <${BUILDER_EMAIL}>`;
		assert.equal(commit, `${bot}|${bot}`);
		assert.equal(gitOf(folderOf(RUN).code, "config", "--local", "user.email"), BUILDER_EMAIL);
		assert.deepEqual(
			world.used.filter((each) => each.call.argv.includes("--global")),
			[],
		);
		const engine = JSON.parse(readFileSync(join(folderOf(RUN).record, "engine-call.json"), "utf8"));
		assert.deepEqual(
			engine.environment.filter((name: string) => TOKEN_VARIABLES.some((each) => each === name)),
			[],
		);
		const secrets = [
			...world.issued.map((each) => each.token),
			world.keys.builder.marker,
			world.keys.reviewer.marker,
			"PRIVATE KEY",
		];
		const files = filesUnder(runsRoot);
		assert.ok(files.length > 10, `${files.length} files`);
		for (const secret of secrets) {
			assert.deepEqual(
				world.lines.filter((line) => line.includes(secret)),
				[],
				secret,
			);
			assert.deepEqual(
				files.filter((path) => readFileSync(path, "latin1").includes(secret)),
				[],
				secret,
			);
		}
	},
);

test("the reviewer actor gets the token of the reviewer App, or the token of the builder App when no reviewer App is stored", async () => {
	for (const reviewer of [true, false]) {
		const world = appCommandWorld(api, { reviewer });
		const writer = await writerFor(world.parts, [REPOSITORY]);
		assert.ok(typeof writer !== "string", String(writer));
		const appOf = (token: string) => world.issued.find((each) => each.token === token)?.appId;
		assert.deepEqual(
			[appOf(writer.tokenOf("builder")), appOf(writer.tokenOf("reviewer"))],
			[BUILDER.id, reviewer ? REVIEWER.id : BUILDER.id],
		);
		assert.equal(writer.login, BUILDER.login);
		assert.deepEqual(world.used, []);
	}
});

test(
	"a stored builder App that is not installed on the owner of the repository stops the command with one line before any call to gh or git",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const notInstalled = appCommandWorld(api, { installedOn: "someone-else" });
		assert.equal(await notInstalled.run(), EXIT_WHEN_NO_BUILDER_APP_IS_STORED);
		assert.deepEqual(notInstalled.lines, [
			`limen: The builder App ${BUILDER.slug} gives no token for ${REPOSITORY}: The App is not installed on octo. Install it there first.`,
		]);
		assert.deepEqual(notInstalled.used, []);
		assert.deepEqual(readdirSync(notInstalled.world.runsRoot), []);
	},
);

test("a stored reviewer App that gives no token stops nothing: the writer works as the builder App, says once why no reviewer run starts, and a reviewer call gets the token of the builder", async () => {
	const noKey = appCommandWorld(api, { reviewer: true, reviewerKey: false });
	const writer = await writerFor(noKey.parts, [REPOSITORY]);
	assert.ok(typeof writer !== "string", String(writer));
	const why = `The reviewer App ${REVIEWER.slug} gives no token for ${REPOSITORY}: The private key of the reviewer App ${REVIEWER.slug} is not in the store: No secret ${REVIEWER.slug}`;
	assert.equal(writer.whyNoReviewerRunIn(REPOSITORY), why);
	assert.equal(
		writer.startLineIn(REPOSITORY),
		`Writes to GitHub as ${BUILDER.login}, the builder App. No reviewer run starts: ${why}. A pull request that must get a review waits for the approval of a person.`,
	);
	const appOf = (token: string) => noKey.issued.find((each) => each.token === token)?.appId;
	assert.equal(appOf(writer.tokenOf("reviewer")), BUILDER.id);
	const stored = await writerFor(appCommandWorld(api, { reviewer: true }).parts, [REPOSITORY]);
	assert.ok(typeof stored !== "string" && stored.whyNoReviewerRunIn(REPOSITORY) === undefined);
});

test("a new repository where the reviewer App gives no token gets no reviewer run and says why, and the repositories of the owner keep their writer after the reviewer token renews", async () => {
	const world = appCommandWorld(api, { reviewer: true });
	let clock = Date.now();
	const parts = { ...world.parts, now: () => clock };
	const [owner] = REPOSITORY.split("/");
	const gamma = `${owner}/gamma`;
	const issueToken = api.issueToken;
	api.issueToken = (appId, installationId) => {
		const asked = JSON.stringify(api.tokenRequests.at(-1)?.body);
		const refusedForGamma = appId === REVIEWER.id && asked.includes('"gamma"');
		return refusedForGamma ? undefined : issueToken?.(appId, installationId);
	};
	const writer = await writerFor(parts, [REPOSITORY]);
	assert.ok(typeof writer !== "string", String(writer));
	const reviewerTokenBefore = writer.tokenOf("reviewer");
	assert.equal(await writer.widen([gamma]), undefined);
	const why = `The reviewer App ${REVIEWER.slug} gives no token for ${REPOSITORY}, ${gamma}: GitHub answered 500 to the request for an installation token on octo: The fake GitHub refused this token request`;
	assert.deepEqual([writer.whyNoReviewerRunIn(REPOSITORY), writer.whyNoReviewerRunIn(gamma)], [undefined, why]);
	assert.match(writer.startLineIn(gamma), /No reviewer run starts: The reviewer App .* gives no token for .*gamma/);
	assert.equal(writer.tokenOf("reviewer"), reviewerTokenBefore);
	clock += 50 * MINUTE_MS;
	assert.equal(await writer.renew(), undefined);
	const renewed = writer.tokenOf("reviewer");
	assert.notEqual(renewed, reviewerTokenBefore);
	assert.equal(world.issued.find((each) => each.token === renewed)?.appId, REVIEWER.id);
	const lastReviewerAsk = JSON.stringify(api.tokenRequests.at(-1)?.body);
	assert.ok(lastReviewerAsk.includes(`"${REPOSITORY.split("/")[1]}"`) && !lastReviewerAsk.includes('"gamma"'));
});

test(
	"each call uses a token that has not ended: the command renews a token between ticks before it ends, and a failed renewal skips that tick with no call to GitHub",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const longer = LONGER_THAN_THIS_TEST_ON_ITS_CLOCK_MS;
		const limits = { ...PROPOSED_LIMITS, renewMs: longer, stallMs: longer, mostRunMs: longer };
		const world = appCommandWorld(api, { reviewer: true, clockStepMs: 50 * MINUTE_MS, limits });
		world.onLine.push((line) => {
			if (line.startsWith("claimed attempt 1")) {
				world.refusals.left = 1;
			}
		});
		assert.equal(await world.run(), 0);
		assert.ok(world.lines.includes(`published ${RUN}: ready`), world.lines.join("\n"));
		const endOf = new Map(world.issued.map((each) => [each.token, each.expiresAt]));
		const withAnEndedToken = world.used.filter(
			(each) => (endOf.get(each.call.environment?.GH_TOKEN ?? "") ?? 0) <= each.at,
		);
		assert.deepEqual(
			withAnEndedToken.map((each) => each.call.argv.join(" ")),
			[],
		);
		const builderTokensInUse = new Set(world.used.map((each) => each.call.environment?.GH_TOKEN));
		assert.ok(builderTokensInUse.size >= 2, `${builderTokensInUse.size} builder tokens were used`);
		const skipped = [
			`The token was not renewed: The builder App ${BUILDER.slug} gives no token for ${REPOSITORY}:`,
			"GitHub answered 500 to the request for an installation token on octo: The fake GitHub refused this token request.",
			"This tick is skipped, and the next tick tries again.",
		].join(" ");
		const at = world.events.indexOf(`line: ${skipped}`);
		assert.ok(at > 0, world.lines.join("\n"));
		assert.deepEqual([world.events[at - 1], world.events[at + 1]], ["sleep", "sleep"]);
	},
);

test(
	"a run mark in a comment of the owner is not a run when the builder App writes, so a run starts",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const now = Date.now();
		const mark = { run: RUN, role: "builder", machine: "other", state: "ended", outcome: "ready" };
		const line = `<!-- limen-run ${JSON.stringify({ ...mark, sawUpTo: now, lastSeen: now, endedAt: now })} -->`;
		const withApp = appCommandWorld(api);
		withApp.world.github.addComment(7, line, { user: OWNER, author_association: "OWNER" });
		assert.equal(await withApp.run(), 0);
		assert.ok(withApp.lines.includes(`published ${RUN}: ready`), withApp.lines.join("\n"));
		const inputs = readIssue(asTheOwner(withApp.world.github.exec), REPOSITORY, 7, BUILDER.login).view.inputs;
		assert.deepEqual(
			inputs.map((input) => input.kind),
			["request"],
		);
	},
);

test("the bot user of an App comes from GitHub, and a failed lookup names the status and never the token", async () => {
	const secret = "ghs_SECRET-OF-THE-LOOKUP";
	api.users.set("limen-builder-maya[bot]", 77);
	assert.deepEqual(await botUserOf(api.url, "limen-builder-maya", secret), {
		login: "limen-builder-maya[bot]",
		id: 77,
	});
	await assert.rejects(botUserOf(api.url, "limen-nobody", secret), (error: unknown) => {
		assert.ok(error instanceof Error);
		assert.equal(error.message, "GitHub answered 404 to the lookup of the user limen-nobody[bot]: Not Found.");
		return true;
	});
});

test("only bin/main.ts wires the real secret store and the real GitHub API into limen watch", () => {
	const real = ["fileStore(", "GITHUB_API"];
	const sources = sourceFilesIn(["host", "github", "cli", "machine"]);
	const wired = sources.filter((path) => real.some((name) => readFileSync(join(root, path), "utf8").includes(name)));
	assert.deepEqual(wired, []);
	const entry = readFileSync(join(root, "bin", "limen.ts"), "utf8");
	assert.ok(real.every((name) => !entry.includes(name)));
	const bin = readFileSync(join(root, "bin", "main.ts"), "utf8");
	assert.deepEqual(
		real.filter((name) => !bin.includes(name)),
		[],
	);
});
