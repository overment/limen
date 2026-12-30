import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { localRunsHere } from "../host/machine.ts";
import { lineOfTheNewestBase } from "../host/newest-base.ts";
import { watchCommand } from "../host/watch.ts";
import { branchHead } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { gitIn, pushCommit } from "./project-repository.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, BETA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const RENEW_IN_EACH_TICK_MS = 1;
const MOST_TICKS = 400;
const runOf = (name: string) => `${name.split("/")[1]}-7-builder-1`;

function worldWithALiveBuilderIn(names: readonly string[]) {
	const world = watchWorld(names, { realPauseMs: 20 });
	const limits = { ...TIMES_LONGER_THAN_A_TEST, renewMs: RENEW_IN_EACH_TICK_MS };
	world.writeConfig({ repositories: names, places: ["mac"], limits, engine: FAKE_MODEL });
	for (const name of names) {
		const github = world.githubOf(name);
		github.pollNamesTheBases = true;
		github.addIssue({ number: 7, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" });
	}
	const folderOf = (name: string) => world.folderOf(runOf(name), name);
	const renewals = (name: string) => world.lines.filter((line) => line.startsWith(`${name}#7: renewed ${runOf(name)}`));
	const goOn = () => names.forEach((name) => void writeFileSync(join(folderOf(name).record, "go-on"), ""));
	world.afterEachTick.push(({ number }) => {
		const ended = number > 1 && localRunsHere(world.runsRoot).length === 0;
		if (ended || number > MOST_TICKS) {
			world.controller.abort();
		}
	});
	return { world, folderOf, renewals, goOn };
}

test(
	"while a builder works, a renewal offers the newest base beside its checkout and says so once; the first message named the command, and the run publishes with nothing merged",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, folderOf, renewals, goOn } = worldWithALiveBuilderIn([ALPHA]);
		const bare = world.repositories[0]?.bare ?? "";
		const folder = folderOf(ALPHA);
		const start = branchHead(bare, "main");
		let newest = "";
		world.afterEachTick.push(() => {
			if (newest === "" && renewals(ALPHA).length > 0) {
				newest = pushCommit(bare, { "later.txt": "Later.\n" });
			}
			if (existsSync(join(folder.work, "base.bundle"))) {
				goOn();
			}
		});
		assert.equal(await world.watch(), 0);
		const said = world.lines.join("\n");
		const offers = renewals(ALPHA).filter((line) =>
			line.endsWith(`; its base.bundle holds main at ${newest.slice(0, 7)}`),
		);
		assert.equal(offers.length, 1, said);
		const message = readFileSync(join(folder.record, "task.md"), "utf8");
		const line = lineOfTheNewestBase({ defaultBranch: "main", folders: [folder.code] });
		assert.ok(message.includes(`Base: main at commit ${start}.\n`) && message.includes(`\n${line}\n`), message);
		assert.ok(world.lines.includes(`${ALPHA}#7: published ${runOf(ALPHA)}: ready`), said);
		assert.equal(gitIn(bare, "merge-base", "main", "run/7"), start);
	},
);

test(
	"fetches of the bases that hang come after the renewal of the lease and share 15 seconds over the repositories of a tick, are said once, and both runs publish",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const names = [ALPHA, BETA];
		const { world, renewals, goOn } = worldWithALiveBuilderIn(names);
		const bares = world.repositories.map(({ bare }) => bare);
		const leasesOf = () => bares.map((bare) => lockIn(bare, 7)?.expiresAt ?? 0);
		let moved = false;
		let leasesBeforeTheTick: number[] = [];
		const hung: { readonly tick: number; readonly repository: number; readonly limitMs: number }[] = [];
		world.afterEachTick.push(() => {
			leasesBeforeTheTick = leasesOf();
			if (!moved && names.every((name) => renewals(name).length > 0)) {
				moved = bares.map((bare) => pushCommit(bare, { "later.txt": "Later.\n" })).length > 0;
			}
			if (hung.length === names.length) {
				goOn();
			}
		});
		const realNow = performance.now.bind(performance);
		let timeOfTheHangs = 0;
		mock.method(performance, "now", () => realNow() + timeOfTheHangs);
		const git: typeof world.parts.git = (call) => {
			if (!call.argv.includes("--no-auto-maintenance")) {
				return world.parts.git(call);
			}
			const repository = bares.findIndex((bare) => call.argv.includes(bare));
			assert.ok((leasesOf()[repository] ?? 0) > (leasesBeforeTheTick[repository] ?? 0));
			const limitMs = call.timeoutMs ?? Number.POSITIVE_INFINITY;
			hung.push({ tick: world.ticks.length, repository, limitMs });
			timeOfTheHangs += limitMs;
			throw new Error("git fetch timed out");
		};
		assert.equal(await watchCommand([], { ...world.parts, git }, world.controller.signal), 0);
		const said = world.lines.join("\n");
		assert.deepEqual(
			hung.map(({ repository }) => repository),
			[0, 1],
			said,
		);
		assert.ok(hung.every(({ limitMs }) => limitMs <= 15_000));
		assert.notEqual(hung[0]?.tick, hung[1]?.tick, "the second repository waits for its next renewal");
		for (const name of names) {
			assert.equal(renewals(name).filter((line) => line.includes("timed out")).length, 1, said);
			assert.ok(world.lines.includes(`${name}#7: published ${runOf(name)}: ready`), said);
		}
	},
);
