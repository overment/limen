import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readStoredApps, storeApp } from "../apps/config.ts";
import { readMachineConfig } from "../host/config.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { drainFileIn, drainsIn, localRunsHere } from "../host/machine.ts";
import { isOver } from "../host/run-folder.ts";
import { repositoriesOfEachTick } from "../host/settings.ts";
import { watchCommand } from "../host/watch.ts";
import { capacityReport } from "../machine/capacity.ts";
import { BUILDER, REVIEWER } from "./app-command-world.ts";
import { memoryStore, testKey } from "./apps-fakes.ts";
import { apiPathOf, branchHead, pollOf, requestsOf, runMarksOf } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import { asTheApps, mergeWorld } from "./merge-world.ts";
import { pushCommit } from "./project-repository.ts";
import { putRun } from "./runs-world.ts";
import { TEST_THAT_STARTS_PROCESSES, until, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";
import { ALPHA, BETA, FAKE_MODEL, stopTheLiveEnginesIn, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const GAMMA = "octo/gamma";
const MAC = { platform: "darwin", home: "/home/a" };
const HOUR_MS = 3_600_000;
const KEEPS = "The watch keeps the configuration that it has.";
const configLines = (lines: readonly string[]) => lines.filter((line) => line.startsWith("config: "));
const ticksThatList = (world: ReturnType<typeof watchWorld>, repository: string) =>
	world.ticks.filter((tick) => requestsOf(tick.calls).includes(pollOf(repository))).map((tick) => tick.number);

const api = await fakeGitHubOfThisFile();

test(
	"a held host writes the live grant to one run and honors revocation during the next checkout",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		const config = { repositories: [ALPHA], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL };
		const git: typeof world.parts.git = (call) => {
			if (call.argv.includes("switch") && call.argv.includes("run/2")) {
				world.writeConfig(config);
			}
			return world.parts.git(call);
		};
		const parts = { ...world.parts, git, home: realpathSync(world.parts.home) };
		const grant = { id: "alpha", sha256: "a".repeat(64) };
		const add = (number: number) =>
			world.githubOf(ALPHA).addIssue({ number, labels: ["run:mac"], body: "Fake engine: sleep" });
		world.writeConfig(config);
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				world.writeConfig({ ...config, references: { [ALPHA]: [grant] } });
				add(1);
			}
			if (number === 2) {
				add(2);
			}
			if (number === 3) {
				world.controller.abort();
			}
		});
		assert.equal(await watchCommand([], parts, world.controller.signal), 0, world.lines.join("\n"));
		assert.deepEqual(configLines(world.lines), []);
		const text = (issue: number, name: string) =>
			readFileSync(join(world.folderOf(`alpha-${issue}-builder-1`).record, name), "utf8");
		assert.deepEqual(JSON.parse(text(1, "sandbox.json")).references, [grant]);
		assert.match(text(1, "task.md"), /\/references\/alpha\.md/);
		assert.ok(!text(1, "task.md").includes(grant.sha256));
		assert.equal(JSON.parse(text(2, "sandbox.json")).references, undefined);
		assert.doesNotMatch(text(2, "task.md"), /\/references\//);
	},
);

test(
	"the watch intersects base knowledge pins with the last grant and refuses a revoked start",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		const repository = world.repositories[0];
		assert.ok(repository);
		const pin = { id: "street", sha256: "a".repeat(64) };
		const other = { id: "other", sha256: "b".repeat(64) };
		pushCommit(repository.bare, { ".github/limen.json": JSON.stringify({ knowledge: [pin] }) });
		const config = { repositories: [ALPHA], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL };
		world.writeConfig({ ...config, knowledge: { [ALPHA]: [pin, other] } });
		const git: typeof world.parts.git = (call) => {
			if (call.argv.includes("switch") && call.argv.includes("run/2")) {
				world.writeConfig(config);
			}
			return world.parts.git(call);
		};
		const parts = { ...world.parts, git, home: realpathSync(world.parts.home) };
		const add = (number: number) =>
			repository.github.addIssue({ number, labels: ["run:mac"], body: "Fake engine: sleep" });
		add(1);
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				add(2);
			}
			if (number === 2) {
				world.controller.abort();
			}
		});
		assert.equal(await watchCommand([], parts, world.controller.signal), 0, world.lines.join("\n"));
		const record = (n: number) => world.folderOf(`alpha-${n}-builder-1`).record;
		assert.deepEqual(JSON.parse(readFileSync(join(record(1), "sandbox.json"), "utf8")).knowledge, [pin]);
		const message = readFileSync(join(record(1), "task.md"), "utf8");
		assert.match(message, /knowledge sources .*street/);
		assert.ok(!message.includes(pin.sha256));
		assert.equal(existsSync(join(record(2), "sandbox.json")), false);
		assert.ok(
			world.lines.some((line) => line.includes("no engine started")),
			world.lines.join("\n"),
		);
	},
);

test("a reviewer gets no grant revoked during the pull request read", TEST_THAT_STARTS_PROCESSES, async () => {
	const { world, pushTo, stopAfter } = mergeWorld(api, { rule: '{"review":"always"}' });
	const head = branchHead(world.repositories[0]?.bare ?? "", "main");
	assert.ok(head);
	pushTo(head);
	const config = { repositories: [ALPHA], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL };
	const grant = { id: "alpha", sha256: "a".repeat(64) };
	world.writeConfig({ ...config, references: { [ALPHA]: [grant] } });
	const run = "alpha-7-reviewer-2";
	const { record } = world.folderOf(run);
	const task = join(record, "task.md");
	let revoked = false;
	const gh: typeof world.parts.gh = (call) => {
		if (apiPathOf(call.argv) === `repos/${ALPHA}/pulls/1` && existsSync(record) && !existsSync(task)) {
			world.writeConfig(config);
			revoked = true;
		}
		return world.parts.gh(call);
	};
	const parts = { ...world.parts, gh, home: realpathSync(world.parts.home) };
	stopAfter(2);
	assert.equal(await watchCommand([], parts, world.controller.signal), 0, world.lines.join("\n"));
	assert.ok(revoked, world.lines.join("\n"));
	assert.equal(world.localRun(run).review.commit, head);
	assert.equal(JSON.parse(readFileSync(join(record, "sandbox.json"), "utf8")).references, undefined);
	assert.doesNotMatch(readFileSync(task, "utf8"), /\/references\//);
});

test("an invalid reload defers the claim without spending the only attempt", TEST_THAT_STARTS_PROCESSES, async () => {
	const world = watchWorld([ALPHA]);
	const config = { repositories: [ALPHA], limits: { mostRunsForOneIssue: 1 }, engine: FAKE_MODEL };
	const run = "alpha-1-builder-1";
	world.writeConfig(config);
	world.afterEachTick.push(({ number, gitCalls }) => {
		if (number === 1) {
			writeFileSync(world.configFile, "{");
			world.githubOf(ALPHA).addIssue({ number: 1, labels: ["run:mac"], body: "Fake engine: sleep" });
		}
		if (number === 2) {
			assert.match(world.lines.join("\n"), /Cannot confirm the current configuration/);
			assert.ok(!gitCalls.some((call) => call.argv.includes("push")));
			assert.equal(existsSync(world.folderOf(run).root), false);
			world.writeConfig(config);
		}
		if (number === 3) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.equal(world.localRun(run).attempt, 1);
});

test(
	"the next tick adds a repository but keeps the startup ceiling even when capacity sees the new one and a matching build",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA, BETA]);
		const limits = { ...TIMES_LONGER_THAN_A_TEST, mostRunsAtOneTime: 1 };
		const config = { repositories: [ALPHA], places: ["gpu"], limits, engine: FAKE_MODEL };
		world.writeConfig(config);
		for (const number of [1, 2]) {
			world.githubOf(BETA).addIssue({ number, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" });
		}
		const fullBuild = world.parts.build.padEnd(40, "0");
		const sleep: typeof world.parts.sleep = async (ms, stop) => {
			await world.parts.sleep(ms, stop);
			if (world.ticks.length === 2) {
				world.writeConfig({ ...config, repositories: [ALPHA, BETA], limits: { ...limits, mostRunsAtOneTime: 2 } });
			}
			if (world.ticks.length !== 3) {
				return;
			}
			assert.ok(world.lines.some((line) => line.includes("started beta-1-builder-1")));
			const { code } = world.folderOf("beta-1-builder-1", BETA);
			await until(() => existsSync(join(code, "early.txt")), "first builder write", WAIT_FOR_A_CHILD_PROCESS_MS);
			const report = await capacityReport({
				...world.parts,
				home: realpathSync(world.parts.home),
				environment: { LIMEN_RUNS_DIR: realpathSync(world.runsRoot) },
			});
			assert.ok("watchCommit" in report);
			assert.equal(report.watchCommit, fullBuild);
			assert.equal(report.configuredCeiling, 2);
			assert.equal(report.physicalHeadroom, 1);
			world.controller.abort();
		};
		try {
			const parts = { ...world.parts, fullBuild, sleep };
			assert.equal(await watchCommand(["--places", "mac"], parts, world.controller.signal), 0);
			assert.match(world.lines[0] ?? "", /^limen watch on studio: octo\/alpha; places mac; at most 1 runs/);
			assert.deepEqual(configLines(world.lines), [
				`config: now watching ${BETA}.`,
				"config: not applied until a restart of the watch: a change of limits.",
			]);
			assert.equal(existsSync(world.folderOf("beta-2-builder-1", BETA).root), false);
			assert.deepEqual(ticksThatList(world, BETA), [3], world.lines.join("\n"));
			assert.deepEqual(ticksThatList(world, ALPHA), [1, 2, 3]);
			const writerLines = world.lines.filter((line) => line.includes(": Writes to GitHub as "));
			assert.deepEqual(
				writerLines.map((line) => line.split(":")[0]),
				[ALPHA, BETA],
			);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test("an owner's writer widens for a new repository, polls in file order and is replaced on removal", async () => {
	const store = memoryStore();
	const world = watchWorld([ALPHA, GAMMA], { store, api: api.url });
	world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL });
	const key = testKey();
	const { id, slug } = BUILDER;
	storeApp(limenPlacesOf(world.parts).appsFile, { role: "builder", id, slug, name: slug });
	store.put(slug, key.privateKeyPem);
	api.installations.splice(0, api.installations.length, { id: 31, login: "octo" });
	api.users.set(BUILDER.login, BUILDER.user);
	api.jwtChecks = [{ appId: id, publicKeyPem: key.publicKeyPem }];
	const tokens: string[] = [];
	api.issueToken = () => {
		const token = `ghs_FAKE-${tokens.length + 1}`;
		tokens.push(token);
		for (const repository of [ALPHA, GAMMA]) {
			world.githubOf(repository).users.set(token, { login: BUILDER.login, type: "Bot" });
		}
		return { token, expiresAt: new Date(world.parts.now() + HOUR_MS).toISOString() };
	};
	const requestsBefore = api.tokenRequests.length;
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			world.writeConfig({ repositories: [GAMMA, ALPHA], engine: FAKE_MODEL });
		}
		if (tick.number === 3) {
			world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL });
		}
		if (tick.number === 4) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(configLines(world.lines), [
		`config: now watching ${GAMMA}.`,
		`config: no longer watching ${GAMMA}.`,
	]);
	const writerLines = world.lines.filter((line) => line.includes(": Writes to GitHub as "));
	assert.deepEqual(
		writerLines.map((line) => line.split(":")[0]),
		[ALPHA, GAMMA, ALPHA],
	);
	const askedFor = api.tokenRequests.slice(requestsBefore).map((request) => JSON.stringify(request.body));
	assert.deepEqual(
		askedFor.map((body) => ["alpha", "gamma"].filter((name) => body.includes(`"${name}"`))),
		[["alpha"], ["alpha", "gamma"], ["alpha"]],
		"removal replaces the shared writer with one scoped to alpha alone",
	);
	const ofTheThirdTick = world.ticks[2]?.calls ?? [];
	assert.deepEqual(requestsOf(ofTheThirdTick), [pollOf(GAMMA), pollOf(ALPHA)]);
	assert.deepEqual(
		ofTheThirdTick.map((call) => call.environment?.GH_TOKEN),
		[tokens[1], tokens[1]],
	);
	assert.equal(world.lines.filter((line) => line.includes("skipped")).length, 0, world.lines.join("\n"));
});

test("a missing builder App stops the retained and returning repositories until they get fresh tokens", async () => {
	const world = watchWorld([ALPHA, GAMMA]);
	asTheApps(world, api, false);
	const { appsFile } = limenPlacesOf(world.parts);
	const apps = readFileSync(appsFile);
	world.writeConfig({ repositories: [ALPHA, GAMMA] });
	world.afterEachTick.push(({ number }) => {
		if (number === 1) {
			world.writeConfig({ repositories: [ALPHA] });
		}
		if (number === 2) {
			writeFileSync(appsFile, "{}");
			world.writeConfig({ repositories: [ALPHA, GAMMA] });
		}
		if (number === 3) {
			writeFileSync(appsFile, apps);
		}
		if (number === 4) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(ticksThatList(world, ALPHA), [1, 2, 4], world.lines.join("\n"));
	assert.deepEqual(ticksThatList(world, GAMMA), [1, 4]);
	assert.deepEqual(world.ticks[2]?.calls, []);
	assert.match(world.lines.join("\n"), /octo\/alpha: skipped .*names no builder App/);
	assert.notEqual(world.ticks[3]?.calls[0]?.environment?.GH_TOKEN, world.ticks[1]?.calls[0]?.environment?.GH_TOKEN);
});

for (const transientFailure of [false, true]) {
	const when = transientFailure ? "on retry" : "at once";
	test(`removal gets a fresh writer for retained repositories ${when} before retrying a refused addition`, async () => {
		const beta = "octo/beta";
		const world = watchWorld([ALPHA, beta, GAMMA]);
		asTheApps(world, api, false);
		world.writeConfig({ repositories: [ALPHA, beta] });
		const issueToken = api.issueToken;
		const scopes: string[][] = [];
		api.issueToken = (app, installation) => {
			const body = JSON.stringify(api.tokenRequests.at(-1)?.body);
			const scope = ["alpha", "beta", "gamma"].filter((name) => body.includes(`"${name}"`));
			scopes.push(scope);
			if (scope.includes("gamma") || (transientFailure && scopes.length === 3)) {
				return undefined;
			}
			return issueToken?.(app, installation);
		};
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				world.writeConfig({ repositories: [ALPHA, beta, GAMMA] });
			}
			if (number === 2) {
				world.writeConfig({ repositories: [GAMMA, ALPHA] });
			}
			if (number === 4) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(ticksThatList(world, ALPHA), transientFailure ? [1, 2, 4] : [1, 2, 3, 4], world.lines.join("\n"));
		assert.deepEqual(ticksThatList(world, beta), [1, 2]);
		assert.deepEqual(ticksThatList(world, GAMMA), []);
		assert.deepEqual(scopes.slice(2), [
			["alpha"],
			transientFailure ? ["alpha"] : ["alpha", "gamma"],
			["alpha", "gamma"],
		]);
		assert.notEqual(world.ticks[3]?.calls[0]?.environment?.GH_TOKEN, world.ticks[1]?.calls[0]?.environment?.GH_TOKEN);
	});
}

for (const retained of [[], ["octo/beta"]]) {
	const writer = retained.length ? "a retained writer" : "no working writer";
	test(`a refused addition cannot block recovery on re-add with ${writer}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const world = watchWorld([ALPHA, GAMMA, ...retained]);
		asTheApps(world, api, false);
		const issueToken = api.issueToken;
		api.issueToken = (app, installation) => {
			if (JSON.stringify(api.tokenRequests.at(-1)?.body).includes('"gamma"')) {
				return undefined;
			}
			return issueToken?.(app, installation);
		};
		const config = { engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };
		world.writeConfig({ ...config, repositories: [ALPHA, ...retained] });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" });
		const run = "alpha-7-builder-1";
		const { record } = world.folderOf(run);
		const bare = world.repositories[0]?.bare ?? "";
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				assert.equal(lockIn(bare, 7)?.run, run);
				writeFileSync(drainFileIn(world.runsRoot), "");
				world.writeConfig({ ...config, repositories: [GAMMA, ...retained] });
				writeFileSync(join(record, "go-on"), "");
			}
			if (number === 2) {
				world.writeConfig({ ...config, repositories: [GAMMA, ...retained, ALPHA] });
			}
			if (number === 3) {
				assert.deepEqual(ticksThatList(world, ALPHA), [1, 3], world.lines.join("\n"));
			}
			if (isOver(record)) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(ticksThatList(world, GAMMA), []);
		assert.deepEqual(
			runMarksOf(github, 7, BUILDER.login).map((mark) => mark.outcome),
			["ready"],
			world.lines.join("\n"),
		);
		assert.equal(lockIn(bare, 7), undefined);
		assert.equal(drainsIn(world.runsRoot), true);
	});
}

test(
	"removal preserves a retained review when another retained repository has only builder access",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const beta = "octo/beta";
		const world = watchWorld([ALPHA, beta, GAMMA]);
		asTheApps(world, api);
		const issueToken = api.issueToken;
		let alphaReviewer: string | undefined;
		api.issueToken = (app, installation) => {
			const body = JSON.stringify(api.tokenRequests.at(-1)?.body);
			if (app === REVIEWER.id && body.includes('"gamma"')) {
				return undefined;
			}
			const issued = issueToken?.(app, installation);
			if (app === REVIEWER.id && !body.includes('"beta"')) {
				alphaReviewer = issued?.token;
			}
			return issued;
		};
		const config = { engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };
		world.writeConfig({ ...config, repositories: [ALPHA, beta] });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac", "review"], body: "Fake reviewer waits" });
		const { record } = world.folderOf("alpha-7-reviewer-2");
		let addedAt = 0;
		world.afterEachTick.push(({ number }) => {
			if (!addedAt && localRunsHere(world.runsRoot).some(({ facts }) => facts.review)) {
				addedAt = number;
				writeFileSync(drainFileIn(world.runsRoot), "");
				world.writeConfig({ ...config, repositories: [ALPHA, beta, GAMMA] });
			}
			if (addedAt && number === addedAt + 1) {
				world.writeConfig({ ...config, repositories: [GAMMA, ALPHA] });
				writeFileSync(join(record, "go-on"), "");
			}
			if (isOver(record) || (addedAt && number >= addedAt + 10)) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		const lines = world.lines.join("\n");
		assert.deepEqual(
			github.pullRequests[0]?.reviews.map(({ user }) => user.login),
			[REVIEWER.login],
			lines,
		);
		const approval = github.calls.find(({ argv }) => argv.includes("event=APPROVE"));
		assert.ok(alphaReviewer);
		assert.equal(approval?.environment?.GH_TOKEN, alphaReviewer);
		assert.ok(ticksThatList(world, GAMMA).includes(addedAt + 2));
		const replacement = lines.slice(lines.indexOf(`config: no longer watching ${beta}.`));
		assert.match(replacement, /octo\/gamma: Writes to GitHub as .*No reviewer run starts/);
		assert.equal(isOver(record), true);
	},
);

test(
	"a transient reviewer refusal during writer replacement does not disable review of the running builder",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const beta = "octo/beta";
		const world = watchWorld([ALPHA, beta]);
		asTheApps(world, api);
		const issueToken = api.issueToken;
		const attempts: unknown[] = [];
		api.issueToken = (app, installation) => {
			if (app === REVIEWER.id) {
				attempts.push(api.tokenRequests.at(-1)?.body);
				if (attempts.length === 2) {
					return undefined;
				}
			}
			return issueToken?.(app, installation);
		};
		const config = { engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };
		world.writeConfig({ ...config, repositories: [ALPHA, beta] });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac", "review"], body: "Fake reviewer: approve" });
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				assert.equal(localRunsHere(world.runsRoot)[0]?.facts.run, "alpha-7-builder-1");
				world.writeConfig({ ...config, repositories: [ALPHA] });
			}
			if (number === 3) {
				assert.equal(attempts.length, 3, world.lines.join("\n"));
			}
			if (github.pullRequests[0]?.reviews.length) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(
			attempts,
			[{ repositories: ["alpha", "beta"] }, { repositories: ["alpha"] }, { repositories: ["alpha"] }],
			world.lines.join("\n"),
		);
		assert.deepEqual(
			github.pullRequests[0]?.reviews.map(({ user }) => user.login),
			[REVIEWER.login],
		);
	},
);

test(
	"under drain the last repository retries a refused reviewer token without a restart or a configuration change",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const beta = "octo/beta";
		const world = watchWorld([ALPHA, beta]);
		asTheApps(world, api);
		const issueToken = api.issueToken;
		const attempts: unknown[] = [];
		let fresh: string | undefined;
		api.issueToken = (app, installation) => {
			if (app !== REVIEWER.id || !drainsIn(world.runsRoot)) {
				return issueToken?.(app, installation);
			}
			attempts.push(api.tokenRequests.at(-1)?.body);
			if (attempts.length === 1) {
				return undefined;
			}
			const issued = issueToken?.(app, installation);
			fresh = issued?.token;
			return issued;
		};
		const config = { engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };
		world.writeConfig({ ...config, repositories: [ALPHA, beta] });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac", "review"], body: "Fake reviewer: approve" });
		const run = "alpha-7-reviewer-2";
		const { record } = world.folderOf(run);
		const bare = world.repositories[0]?.bare ?? "";
		let removedAt = 0;
		world.afterEachTick.push(({ number }) => {
			if (!removedAt && localRunsHere(world.runsRoot).some(({ facts }) => facts.run === run)) {
				removedAt = number;
				writeFileSync(drainFileIn(world.runsRoot), "");
				world.writeConfig({ ...config, repositories: [ALPHA] });
			}
			if (removedAt && number === removedAt + 1) {
				assert.equal(attempts.length, 1);
				assert.equal(lockIn(bare, 7)?.run, run);
				assert.equal(isOver(record), false);
				assert.deepEqual(github.pullRequests[0]?.reviews, []);
			}
			if (isOver(record) || (removedAt && number >= removedAt + 10)) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(attempts, [{ repositories: ["alpha"] }, { repositories: ["alpha"] }], world.lines.join("\n"));
		assert.ok(fresh);
		const approvals = github.calls.filter(({ argv }) => argv.includes("event=APPROVE"));
		assert.deepEqual(
			approvals.map(({ environment }) => environment?.GH_TOKEN),
			[fresh],
		);
		assert.equal(lockIn(bare, 7), undefined);
		assert.equal(isOver(record), true);
		assert.equal(drainsIn(world.runsRoot), true);
	},
);

for (const restore of ["before re-add", "on retry"]) {
	test(
		`restoring the reviewer App ${restore} recovers one review under drain with a sibling still listed`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const beta = "octo/beta";
			const world = watchWorld([ALPHA, beta]);
			asTheApps(world, api);
			const { appsFile } = limenPlacesOf(world.parts);
			const { builder, reviewer } = readStoredApps(appsFile);
			assert.ok(reviewer);
			const config = { repositories: [ALPHA, beta], engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };
			world.writeConfig(config);
			const github = world.githubOf(ALPHA);
			github.addIssue({ number: 7, labels: ["run:mac", "review"], body: "Fake reviewer: approve" });
			const run = "alpha-7-reviewer-2";
			const { record } = world.folderOf(run);
			const bare = world.repositories[0]?.bare ?? "";
			let removed = false;
			let addedBackAt = 0;
			world.afterEachTick.push(({ number }) => {
				const local = localRunsHere(world.runsRoot).find(({ facts }) => facts.run === run);
				if (!removed && local) {
					removed = true;
					writeFileSync(drainFileIn(world.runsRoot), "");
					writeFileSync(appsFile, JSON.stringify({ builder }));
					world.writeConfig({ ...config, repositories: [beta] });
				} else if (!addedBackAt && local?.hasResult && !local.processAlive) {
					addedBackAt = number;
					world.writeConfig(config);
				}
				if (addedBackAt && number === addedBackAt + (restore === "before re-add" ? 0 : 2)) {
					assert.equal(lockIn(bare, 7)?.run, run);
					assert.equal(isOver(record), false);
					assert.deepEqual(github.pullRequests[0]?.reviews, []);
					storeApp(appsFile, reviewer);
				}
				if (addedBackAt && number === addedBackAt + 6) {
					world.controller.abort();
				}
			});
			assert.equal(await world.watch(), 0);
			assert.deepEqual(
				github.pullRequests[0]?.reviews.map(({ user }) => user.login),
				[REVIEWER.login],
				world.lines.join("\n"),
			);
			assert.ok(world.lines.some((line) => line.startsWith(`${beta}: Writes`) && line.includes("reviews as")));
			assert.equal(lockIn(bare, 7), undefined);
			assert.equal(isOver(record), true);
			assert.equal(drainsIn(world.runsRoot), true);
		},
	);
}

test("re-adding the only reviewable repository requests reviewer access for it alone", async () => {
	const world = watchWorld([ALPHA, GAMMA]);
	asTheApps(world, api);
	const issueToken = api.issueToken;
	const scopes: unknown[] = [];
	api.issueToken = (app, installation) => {
		if (app === REVIEWER.id) {
			const body = api.tokenRequests.at(-1)?.body;
			scopes.push(body);
			if (JSON.stringify(body).includes('"gamma"')) {
				return undefined;
			}
		}
		return issueToken?.(app, installation);
	};
	const lists = [[ALPHA], [ALPHA, GAMMA], [GAMMA], [GAMMA, ALPHA]];
	world.writeConfig({ repositories: lists[0] });
	world.afterEachTick.push(({ number }) => {
		if (number === lists.length) {
			world.controller.abort();
			return;
		}
		world.writeConfig({ repositories: lists[number] });
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(scopes, [
		{ repositories: ["alpha"] },
		{ repositories: ["alpha", "gamma"] },
		{ repositories: ["alpha"] },
	]);
	assert.deepEqual(ticksThatList(world, GAMMA), [2, 3, 4]);
	assert.match(world.lines.filter((line) => line.startsWith(`${ALPHA}: Writes`)).at(-1) ?? "", /reviews as/);
});

test("re-add after loss of App access cannot reuse a cached writer: the handoff stays and other repositories continue", async () => {
	const store = memoryStore();
	const world = watchWorld([ALPHA, BETA], { store, api: api.url });
	world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL });
	const key = testKey();
	const { id, slug } = BUILDER;
	storeApp(limenPlacesOf(world.parts).appsFile, { role: "builder", id, slug, name: slug });
	store.put(slug, key.privateKeyPem);
	api.installations.splice(0, api.installations.length, { id: 31, login: "octo" });
	api.users.set(BUILDER.login, BUILDER.user);
	api.jwtChecks = [{ appId: id, publicKeyPem: key.publicKeyPem }];
	api.installations.push({ id: 32, login: "rook" });
	api.issueToken = () => {
		world.githubOf(ALPHA).users.set("ghs_FAKE-1", { login: BUILDER.login, type: "Bot" });
		world.githubOf(BETA).users.set("ghs_FAKE-1", { login: BUILDER.login, type: "Bot" });
		return { token: "ghs_FAKE-1", expiresAt: new Date(world.parts.now() + HOUR_MS).toISOString() };
	};
	const run = "beta-7-builder-1";
	const record = join(world.runsRoot, run, "record");
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			putRun(world.runsRoot, { repository: BETA, issue: 7, started: world.parts.now() });
			writeFileSync(join(record, "result.json"), "private handoff");
			world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL });
			api.installations.pop();
		}
		if (tick.number === 2) {
			world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL });
		}
		if (tick.number === 4) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(
		world.lines.filter((line) => line.startsWith("config: ") || line.startsWith(`${BETA}: skipped`)),
		[
			`config: no longer watching ${BETA}.`,
			`config: now watching ${BETA}.`,
			`${BETA}: skipped in each tick until its writer works: The builder App ${slug} gives no token for ${BETA}: The App is not installed on rook. Install it there first.`,
		],
	);
	assert.deepEqual(ticksThatList(world, BETA), [1]);
	assert.deepEqual(ticksThatList(world, ALPHA), [1, 2, 3, 4]);
	const warnings = world.lines.filter((line) => line.includes(`${BETA}#7: ${run}`));
	assert.equal(warnings.length, 2);
	assert.match(warnings[1] ?? "", /no working writer.*Check App access/);
	assert.equal(isOver(record), false);
	assert.equal(readFileSync(join(record, "result.json"), "utf8"), "private handoff");
});

test("a configuration file that no longer parses keeps the old configuration: not JSON, a wrong field, gone or not readable, with one line when that starts, one when its reason changes and one when it parses again, and the watch never ends for it", async () => {
	const world = watchWorld([ALPHA]);
	const config = { repositories: [ALPHA], engine: FAKE_MODEL };
	world.writeConfig(config);
	const writes: Record<number, () => void> = {
		1: () => writeFileSync(world.configFile, "{ repositories"),
		3: () => world.writeConfig({ ...config, limits: { leaseMs: 0 } }),
		4: () => rmSync(world.configFile),
		5: () => mkdirSync(world.configFile),
		6: () => {
			rmSync(world.configFile, { recursive: true });
			world.writeConfig(config);
		},
		8: () => world.controller.abort(),
	};
	world.afterEachTick.push((tick) => writes[tick.number]?.());
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const lines = configLines(world.lines);
	const [aFolderIsThere] = lines.splice(3, 1);
	assert.match(
		aFolderIsThere ?? "",
		/^config: .+config\.json is not JSON: EISDIR.+\. The watch keeps the configuration that it has\.$/,
	);
	assert.match(
		lines[0] ?? "",
		/^config: .+config\.json is not JSON: .+\. The watch keeps the configuration that it has\.$/,
	);
	assert.deepEqual(lines.slice(1), [
		`config: ${world.configFile}: the field "limits.leaseMs" must be a whole number above 0. ${KEEPS}`,
		`config: The configuration file ${world.configFile} does not exist. ${KEEPS}`,
		`config: ${world.configFile} holds a configuration again.`,
	]);
	assert.deepEqual(ticksThatList(world, ALPHA), [1, 2, 3, 4, 5, 6, 7, 8]);
	assert.equal(
		world.lines.at(-1),
		"limen watch stopped after its tick. 0 live run(s) go on. The next watch serves only configured repositories.",
	);
});

test("a removed repository leaves the watch at the next tick with one line, and a change of another field does not apply: one line for each change says that it needs a restart, not one in each tick, and one line says when the file needs none any more", async () => {
	const world = watchWorld([ALPHA, BETA]);
	const config = { repositories: [ALPHA, BETA], engine: FAKE_MODEL };
	world.writeConfig(config);
	world.githubOf(ALPHA).addIssue({ number: 1, labels: ["run:gpu", "needs-owner"] });
	const changed = { repositories: [ALPHA], engine: FAKE_MODEL, places: ["gpu"], limits: { mostRunsAtOneTime: 5 } };
	const writes: Record<number, () => void> = {
		1: () => world.writeConfig(changed),
		2: () => world.writeConfig({ ...changed, limits: { mostRunsAtOneTime: 6 } }),
		3: () => world.writeConfig({ ...config, limits: { mostRunsAtOneTime: 0 } }),
		4: () => world.writeConfig(changed),
		5: () => world.writeConfig({ ...changed, machine: "m9" }),
		7: () => world.writeConfig(config),
		9: () => world.controller.abort(),
	};
	world.afterEachTick.push((tick) => writes[tick.number]?.());
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const waits = "config: not applied until a restart of the watch";
	assert.deepEqual(
		world.lines.filter((line) => line.includes("config: ")),
		[
			`config: no longer watching ${BETA}.`,
			`${waits}: a change of limits, places.`,
			`config: ${world.configFile}: the field "limits.mostRunsAtOneTime" must be a whole number above 0. ${KEEPS}`,
			`config: ${world.configFile} holds a configuration again.`,
			`${waits}: a change of limits, machine, places.`,
			`config: now watching ${BETA}.`,
			"config: the file holds no change that needs a restart any more.",
		],
		"another value and recovery from a rejected edit leave the same fields waiting until the file reverts",
	);
	assert.deepEqual(ticksThatList(world, BETA), [1, 8, 9], "a removed repository is not watched until it is back");
	const readsOfTheIssueOfAnotherPlace = world.calls.filter((call) => apiPathOf(call.argv)?.endsWith("/issues/1"));
	assert.deepEqual(readsOfTheIssueOfAnotherPlace, [], "the places of the start still hold");
});

test(
	"removal leaves the engine alone, and a restart and an authorised re-add under drain recover only its handoff",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA, BETA]);
		const config = { repositories: [ALPHA, BETA], engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };
		world.writeConfig(config);
		const github = world.githubOf(BETA);
		const bare = world.repositories[1]?.bare ?? "";
		const run = "beta-7-builder-1";
		const { record } = world.folderOf(run, BETA);
		github.addIssue({ number: 7, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" });
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				assert.equal(lockIn(bare, 7)?.run, run);
				world.writeConfig({ ...config, repositories: [ALPHA] });
				github.addIssue({ number: 8, labels: ["run:mac"] });
			}
			if (number === 2) {
				assert.equal(localRunsHere(world.runsRoot)[0]?.processAlive, true);
				writeFileSync(join(record, "go-on"), "");
			}
			const [local] = localRunsHere(world.runsRoot);
			if (local?.hasResult && !local.processAlive) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(ticksThatList(world, BETA), [1]);
		assert.equal(lockIn(bare, 8), undefined);
		assert.deepEqual(github.comments, []);
		assert.equal(isOver(record), false);
		const lines = world.lines.filter((line) => line.includes(`${BETA}#7: ${run}`));
		assert.match(lines[0] ?? "", /engine live.*result.json absent.*re-add/, world.lines.join("\n"));
		const handoff = readFileSync(join(record, "result.json"), "utf8");
		const resumed = new AbortController();
		const restartedAt = world.ticks.length;
		world.lines.length = 0;
		world.afterEachTick.push(({ number }) => {
			if (number === restartedAt + 2) {
				const warnings = world.lines.filter((line) => line.includes(`${BETA}#7: ${run}`));
				assert.equal(warnings.length, 1, world.lines.join("\n"));
				assert.match(warnings[0] ?? "", /result.json present.*re-add/);
				assert.equal(readFileSync(join(record, "result.json"), "utf8"), handoff);
				assert.deepEqual(github.comments, []);
				assert.equal(isOver(record), false);
				writeFileSync(drainFileIn(world.runsRoot), "");
				world.writeConfig(config);
			}
			if (number === restartedAt + 5) {
				resumed.abort();
			}
		});
		assert.equal(await watchCommand([], world.parts, resumed.signal), 0);
		assert.deepEqual(
			runMarksOf(github, 7).map((mark) => mark.outcome),
			["ready"],
			world.lines.join("\n"),
		);
		assert.deepEqual(
			github.pullRequests.map((pull) => pull.head),
			["run/7"],
		);
		assert.equal(github.pullRequests[0]?.comments.length, 1);
		assert.equal(lockIn(bare, 7), undefined);
		assert.equal(isOver(record), true);
		assert.equal(lockIn(bare, 8), undefined);
		assert.deepEqual(runMarksOf(github, 8), []);
	},
);

test(
	"re-add with only builder access keeps a review for an authorised retry under drain",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA, BETA]);
		asTheApps(world, api);
		api.installations.push({ id: 32, login: "rook" });
		const issueToken = api.issueToken;
		let denied = false;
		api.issueToken = (app, installation) =>
			denied && app === REVIEWER.id && installation === 31 ? undefined : issueToken?.(app, installation);
		const config = { repositories: [ALPHA, BETA], engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };
		const remove = () => world.writeConfig({ ...config, repositories: [BETA] });
		world.writeConfig(config);
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac", "review"], body: "Fake reviewer: approve" });
		const bare = world.repositories[0]?.bare ?? "";
		const run = "alpha-7-reviewer-2";
		const { record } = world.folderOf(run);
		let retryAt = 0;
		let result = "";
		world.afterEachTick.push(({ number }) => {
			const local = localRunsHere(world.runsRoot).find(({ facts }) => facts.run === run);
			if (!retryAt && local) {
				if (!denied) {
					denied = true;
					writeFileSync(drainFileIn(world.runsRoot), "");
					remove();
				} else if (local.hasResult && !local.processAlive) {
					result = readFileSync(join(record, "result.json"), "utf8");
					world.writeConfig(config);
					retryAt = number + 2;
				}
			}
			if (number === retryAt) {
				assert.equal(
					github.calls.some(({ argv }) => argv.includes("event=APPROVE")),
					false,
				);
				assert.equal(github.comments.filter(({ issue }) => issue === 7).length, 1);
				assert.equal(lockIn(bare, 7)?.run, run);
				assert.equal(isOver(record), false);
				assert.equal(readFileSync(join(record, "result.json"), "utf8"), result);
				assert.match(world.lines.join("\n"), /alpha-7-reviewer-2.*reviewer App.*retries.*under drain/);
				denied = false;
				remove();
			}
			if (retryAt && number === retryAt + 1) {
				world.writeConfig(config);
			}
			if (retryAt && number === retryAt + 4) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(
			github.pullRequests[0]?.reviews.map(({ user }) => user.login),
			[REVIEWER.login],
			world.lines.join("\n"),
		);
		assert.equal(lockIn(bare, 7), undefined);
		assert.equal(isOver(record), true);
	},
);

test("re-add with another machine's lock retains the result and never publishes it", async () => {
	const world = watchWorld([ALPHA, BETA]);
	world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL });
	const run = putRun(world.runsRoot, { repository: BETA, issue: 7, started: world.parts.now() });
	const record = join(world.runsRoot, run, "record");
	const result = join(record, "result.json");
	writeFileSync(result, "private handoff");
	const github = world.githubOf(BETA);
	github.addIssue({ number: 7, labels: ["run:mac"] });
	const bare = world.repositories[1]?.bare ?? "";
	const lock = lockOfAnotherMachine(run, world.parts.now() + HOUR_MS);
	anotherMachineLocks(bare, 7, lock);
	world.afterEachTick.push(({ number }) => {
		if (number === 1) {
			world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL });
		}
		if (number === 3) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(lockIn(bare, 7), lock);
	assert.equal(readFileSync(result, "utf8"), "private handoff");
	assert.deepEqual(github.comments, []);
	assert.equal(isOver(record), true, "the ordinary lock fence ended the local run");
	assert.match(world.lines.join("\n"), /no matching lock.*preserve the handoff/);
	assert.ok(!world.lines.some((line) => line.includes(`published ${run}`)));
});

test("each field but repositories and references needs a restart, and the line names the field once, also when its value changes again", () => {
	const file = join(mkdtempSync(join(tmpdir(), "limen-live-config-")), "config.json");
	const atStartContent = { repositories: [ALPHA, BETA] };
	const write = (content: unknown) => writeFileSync(file, JSON.stringify(content));
	write(atStartContent);
	const atStart = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof atStart === "object", String(atStart));
	const lines: string[] = [];
	const repositoriesNow = repositoriesOfEachTick(atStart, (line) => lines.push(line), MAC);
	const changes: Record<string, unknown> = {
		machine: "m9",
		places: ["gpu"],
		limits: { tickMs: 5000 },
		engine: { model: "another-model" },
		sandbox: "none",
		readOnlyFolders: ["/opt/tools"],
		machServices: ["com.example.service"],
		localSockets: ["/var/run/helper.sock"],
		commandVariables: { CARGO_HOME: "/opt/cargo" },
		pushOnEvents: [ALPHA],
		runsFolder: "/Volumes/runs",
	};
	for (const [field, value] of Object.entries(changes)) {
		lines.length = 0;
		write({ ...atStartContent, [field]: value });
		assert.deepEqual([repositoriesNow(), repositoriesNow()], [atStart.repositories, atStart.repositories]);
		assert.deepEqual(lines, [`config: not applied until a restart of the watch: a change of ${field}.`]);
	}
	lines.length = 0;
	write({ ...atStartContent, limits: { tickMs: 6000 } });
	repositoriesNow();
	write({ ...atStartContent, limits: { tickMs: 7000 } });
	repositoriesNow();
	write({ repositories: ["OCTO/Alpha", GAMMA, BETA], limits: { tickMs: 7000 } });
	assert.deepEqual(repositoriesNow(), [ALPHA, GAMMA, BETA], "a name keeps the letters that the watch started with");
	write({ repositories: [BETA], limits: { tickMs: 7000 } });
	assert.deepEqual(repositoriesNow(), [BETA], "a removed repository leaves at once");
	assert.deepEqual(lines, [
		"config: not applied until a restart of the watch: a change of limits.",
		`config: now watching ${GAMMA}.`,
		`config: no longer watching ${ALPHA}.`,
		`config: no longer watching ${GAMMA}.`,
	]);
});

test("the watch parses the configuration file again only when a stat of it shows a change: the same time of change, size and file give the repositories of the last parse", () => {
	const file = join(mkdtempSync(join(tmpdir(), "limen-live-config-")), "config.json");
	const SECONDS_OF_A_FIXED_TIME = 1_800_000_000;
	const ZETA = "rook/zeta";
	assert.equal(ZETA.length, BETA.length, "the same size of the file");
	const writeAt = (content: unknown, seconds: number) => {
		writeFileSync(file, JSON.stringify(content));
		utimesSync(file, seconds, seconds);
	};
	writeAt({ repositories: [ALPHA, BETA] }, SECONDS_OF_A_FIXED_TIME);
	const atStart = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof atStart === "object", String(atStart));
	const lines: string[] = [];
	const repositoriesNow = repositoriesOfEachTick(atStart, (line) => lines.push(line), MAC);
	assert.deepEqual(repositoriesNow(), [ALPHA, BETA]);
	writeAt({ repositories: [ALPHA, ZETA] }, SECONDS_OF_A_FIXED_TIME);
	assert.deepEqual(repositoriesNow(), [ALPHA, BETA], "no change in the stat, so no parse");
	utimesSync(file, SECONDS_OF_A_FIXED_TIME + 1, SECONDS_OF_A_FIXED_TIME + 1);
	assert.deepEqual(repositoriesNow(), [ALPHA, ZETA]);
	assert.deepEqual(lines, [`config: no longer watching ${BETA}.`, `config: now watching ${ZETA}.`]);
});
