import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { originOfDocument } from "../github/origin.ts";
import { localRunsHere } from "../host/machine.ts";
import { localRunText, readLocalRunFile } from "../host/run-folder.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { listen } from "./langfuse-receiver.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { pushCommit } from "./project-repository.ts";
import { packageOnTheDisk } from "./provider-packages.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const DEEP = { provider: "one", model: "large-model", thinking: "high" };
const QUICK = { provider: "two", model: "small-model", thinking: "low" };
const DEFAULT_MODEL = "fake/fake-model off";

type Choices = { readonly labels: string[]; readonly body?: string; readonly engines?: object };

function engineWorld({ labels, body = "", engines }: Choices) {
	const review = reviewWorld(api, body, { labels });
	const extension = tempFolderOfATest("limen-package-");
	const deep = { ...DEEP, extensions: [extension] };
	const config = {
		repositories: [ALPHA],
		places: ["mac"],
		limits: TIMES_LONGER_THAN_A_TEST,
		engine: FAKE_MODEL,
		engines: engines ?? { deep, quick: QUICK },
	};
	review.world.writeConfig(config);
	const argvOf = (run: string): string[] =>
		JSON.parse(readFileSync(join(review.world.folderOf(run).record, "engine-call.json"), "utf8")).argv;
	const modelsInTheComments = () =>
		review.github.comments
			.filter(({ issue }) => issue === ISSUE)
			.map(({ body: text }) => originOfDocument(text)?.model);
	return { ...review, config, extension, argvOf, modelsInTheComments };
}

const valueAfter = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1];
const chosenIn = (argv: readonly string[]) =>
	["--provider", "--model", "--thinking"].map((flag) => valueAfter(argv, flag));

function engineInTheTrace(body: string) {
	const [root] = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
	const metadata = (name: string) =>
		root.attributes.find(({ key }: { key: string }) => key === `langfuse.trace.metadata.${name}`)?.value.stringValue;
	const names = ["engineProfile", "provider", "model", "effort"];
	return Object.fromEntries(names.map((name) => [name, metadata(name)]));
}

test(
	"the builder and reviewer share the named engine profile and report it, but only the reviewer gets its granted extension",
	TEST_THAT_STARTS_PROCESSES,
	async (t) => {
		const { posts, environment } = await listen(t);
		const review = engineWorld({ labels: ["run:mac", "review", "engine:deep"], body: "Fake reviewer: approve" });
		const path = join(realpathSync(review.world.parts.home), "audit.ts");
		const code = "export default function audit() {}";
		writeFileSync(path, code);
		pushCommit(review.bare, { ".github/limen.json": JSON.stringify({ extensions: ["audit", "gone"] }) });
		const grant = { name: "audit", path, repositories: [ALPHA], roles: ["reviewer"], sha256: hash("sha256", code) };
		review.world.writeConfig({
			...review.config,
			extensionGrants: [grant, { ...grant, name: "gone", path: `${path}.missing` }],
		});
		Object.assign(review.world.parts.environment, environment);
		const bothTracesArrived = () => posts.length === 2;
		review.stopWhen(() => review.endedOrAsked() && bothTracesArrived());
		try {
			assert.equal(await review.world.watch(), 0, review.world.lines.join("\n"));
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 ready", "alpha-7-reviewer-2 approve"]);
			const named = "one/large-model high (engine:deep)";
			for (const run of ["alpha-7-builder-1", "alpha-7-reviewer-2"]) {
				const argv = review.argvOf(run);
				assert.deepEqual(chosenIn(argv), Object.values(DEEP));
				assert.ok(argv.includes("--no-extensions"));
				assert.equal(argv[argv.indexOf(review.extension) - 1], "-e");
				assert.equal(argv.includes(path), run.includes("reviewer"));
				assert.ok(!argv.includes(`${path}.missing`));
				const local = readLocalRunFile(review.world.folderOf(run).record);
				assert.deepEqual([local?.facts.model, local?.facts.engineProfile], ["one/large-model high", "deep"]);
			}
			assert.match(review.world.lines.join("\n"), /gone.*missing/);
			assert.deepEqual(review.modelsInTheComments(), [named, named]);
			assert.equal(originOfDocument(review.github.pullRequests[0]?.body ?? "")?.model, named);
			assert.match(review.world.lines[0] ?? "", /Engine profiles: deep, quick\./);
			const chosen = { engineProfile: "deep", provider: "one", model: "large-model", effort: "high" };
			assert.deepEqual(
				posts.map(({ body }) => engineInTheTrace(body)),
				[chosen, chosen],
			);
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"one watch starts each issue with its own engine: a profile, another profile, and the default engine with no label",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = engineWorld({ labels: ["run:mac", "engine:Quick"] });
		review.github.addIssue({ number: 8, labels: ["run:mac"] });
		review.github.addIssue({ number: 9, labels: ["run:mac", "engine:deep"] });
		review.stopWhen(() => review.github.pullRequests.length === 3);
		try {
			assert.equal(await review.world.watch(), 0, review.world.lines.join("\n"));
			const models = [7, 8, 9].map((issue) => valueAfter(review.argvOf(`alpha-${issue}-builder-1`), "--model"));
			assert.deepEqual(models, ["small-model", FAKE_MODEL.model, "large-model"]);
			const quick = readLocalRunFile(review.world.folderOf("alpha-7-builder-1").record);
			assert.equal(quick?.facts.engineProfile, "quick");
			assert.equal(localRunText(quick.facts), quick.text, "a new watch reads the record back whole");
			const standard = readLocalRunFile(review.world.folderOf("alpha-8-builder-1").record);
			assert.deepEqual([standard?.facts.model, standard?.facts.engineProfile], [DEFAULT_MODEL, undefined]);
		} finally {
			review.stopTheEngines();
		}
	},
);

test("an issue whose profile this machine does not define stays as it is: no lock, no label, no comment and no run", async () => {
	for (const engines of [undefined, {}]) {
		const review = engineWorld({ labels: ["run:mac", "engine:other"], ...(engines ? { engines } : {}) });
		review.world.afterEachTick.push(({ number }) => {
			assert.equal(lockIn(review.bare, ISSUE), undefined);
			if (number === 3) {
				review.world.controller.abort();
			}
		});
		assert.equal(await review.world.watch(), 0, review.world.lines.join("\n"));
		assert.deepEqual(localRunsHere(review.world.runsRoot), []);
		assert.deepEqual(review.issue()?.labels, ["run:mac", "engine:other"]);
		assert.deepEqual([review.github.comments, review.actionLines()], [[], []]);
	}
});

test("a profile whose extension is not on the disk takes no lock and costs no attempt, so another machine can start the issue", async () => {
	const gone = join(tempFolderOfATest("limen-package-"), "gone");
	const engines = { deep: { ...DEEP, extensions: [gone] } };
	const review = engineWorld({ labels: ["run:mac", "engine:deep"], engines });
	review.world.afterEachTick.push(() => review.world.controller.abort());
	assert.equal(await review.world.watch(), 0);
	assert.deepEqual(review.actionLines(), [
		`${ALPHA}#7: claim-and-start failed: The provider one needs the extension ${gone}, and this path does not exist.`,
	]);
	assert.equal(lockIn(review.bare, ISSUE), undefined);
	assert.deepEqual(review.github.comments, []);
});

test("a new engine whose own tools are on takes no lock and starts no engine, and the line says what to change", async () => {
	const extension = packageOnTheDisk("pi-antigravity", "0.17.0");
	const engines = { deep: { ...DEEP, provider: "antigravity", extensions: [extension] } };
	const review = engineWorld({ labels: ["run:mac", "engine:deep"], engines });
	review.world.afterEachTick.push(() => review.world.controller.abort());
	assert.equal(await review.world.watch(), 0);
	const [line = "", ...others] = review.actionLines();
	assert.deepEqual(others, []);
	assert.match(line, /#7: claim-and-start failed: The provider antigravity has its own tools on, outside the sandbox/);
	assert.match(line, /Use pi-antigravity-acp-provider for Gemini/);
	assert.equal(lockIn(review.bare, ISSUE), undefined);
	assert.deepEqual([review.github.comments, localRunsHere(review.world.runsRoot)], [[], []]);
});

test(
	"two engine labels ask the owner once with both names, and after the owner keeps one and releases the hold the run starts with it",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = engineWorld({ labels: ["run:mac", "engine:deep", "engine:quick"] });
		const { world, github } = review;
		world.afterEachTick.push(({ number }) => {
			const issue = review.issue();
			if (!issue) {
				return;
			}
			if (number === 1) {
				assert.deepEqual(issue.labels, ["run:mac", "engine:deep", "engine:quick", "needs-owner"]);
			}
			if (number === 2) {
				issue.labels = ["run:mac", "engine:deep", "engine:quick"];
			}
			if (number === 3) {
				assert.ok(issue.labels.includes("needs-owner"), "a release that keeps both labels holds the issue again");
				assert.equal(github.comments.length, 1, "with no second comment");
				assert.deepEqual(localRunsHere(world.runsRoot), []);
				issue.labels = ["run:mac", "engine:quick"];
			}
		});
		review.stopWhen(() => github.pullRequests.length === 1);
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const [question] = github.comments;
			const both = "The issue has more than one engine label: `engine:deep`, `engine:quick`. Keep one.";
			assert.ok(question?.body.includes(`- Reason: ${both}`), question?.body);
			assert.match(question?.body ?? "", /<!-- limen-owner-needed -->/);
			assert.equal(originOfDocument(question?.body ?? "")?.model, DEFAULT_MODEL);
			assert.equal(valueAfter(review.argvOf("alpha-7-builder-1"), "--model"), "small-model");
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"a run keeps the engine that it started with: a label that a person adds or changes while it works neither stops it nor renames the engine of its end",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = engineWorld({ labels: ["run:mac", "engine:deep"], body: "Fake engine: wait-for-the-test" });
		const { world, github } = review;
		const { record } = world.folderOf("alpha-7-builder-1");
		world.afterEachTick.push(({ number }) => {
			const issue = review.issue();
			if (number === 1 && issue) {
				issue.labels = ["run:mac", "engine:deep", "engine:quick"];
			}
			if (number === 3) {
				assert.deepEqual(github.comments, [], "a live run gets no question about the labels");
				mkdirSync(record, { recursive: true });
				writeFileSync(join(record, "go-on"), "");
			}
		});
		review.stopWhen(() => github.pullRequests.length === 1);
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 ready"]);
			assert.equal(review.modelsInTheComments()[0], "one/large-model high (engine:deep)");
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"the comment of a run that died names the engine of that run, also when the label changed since",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = engineWorld({ labels: ["run:mac", "engine:deep"], body: "Fake engine: die" });
		const { world } = review;
		world.afterEachTick.push(({ number }) => {
			const issue = review.issue();
			if (number === 1 && issue) {
				issue.labels = ["run:mac", "engine:other"];
			}
		});
		review.stopWhen(() => review.marks().length === 1);
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 died"]);
			assert.deepEqual(review.modelsInTheComments(), ["one/large-model high (engine:deep)"]);
		} finally {
			review.stopTheEngines();
		}
	},
);

test("an engine label that changes between the read and the claim cancels the start and releases the lock", async () => {
	const review = engineWorld({ labels: ["run:mac", "engine:deep"] });
	const { world, github } = review;
	let reads = 0;
	github.failWhen = (argv) => {
		const issue = review.issue();
		if (argv.includes(`repos/${ALPHA}/issues/${ISSUE}`) && ++reads === 2 && issue) {
			issue.labels = ["run:mac", "engine:quick"];
		}
		return undefined;
	};
	world.afterEachTick.push(() => world.controller.abort());
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.equal(reads, 2);
	assert.match(review.actionLines().join("\n"), /the claim of attempt 1 of #7 is stale/);
	assert.deepEqual(localRunsHere(world.runsRoot), []);
	assert.equal(lockIn(review.bare, ISSUE), undefined);
});
