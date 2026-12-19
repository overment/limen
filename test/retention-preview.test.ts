import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import {
	ENGINE_OUTPUT_FILE,
	LOCAL_RUN_FILE,
	OVER_FILE,
	PUBLICATION_RECEIPT,
	RESULT_FILE,
} from "../extension/record.ts";
import { WATCH_LOCK_FILE } from "../extension/watch-lock.ts";
import { lockReference } from "../github/claim.ts";
import { readRunsFolder, removeOldRuns } from "../host/machine.ts";
import { processAlive } from "../host/process.ts";
import {
	createRunFolder,
	type LocalRunFacts,
	localRunText,
	markOver,
	readLocalRun,
	runFolderName,
	writeLocalRun,
} from "../host/run-folder.ts";
import { estimate, inFolder, inRunsRoot } from "../machine/preview-tree.ts";
import { retentionPreview } from "../machine/retention-preview.ts";
import { commandWorld } from "./command-world.ts";
import { newPullRequestFields, ok, runMarksOf } from "./fake-gh.ts";
import { DAY_MS } from "./runs-world.ts";
import { until, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const NOW = Date.parse("2026-12-11T00:00:00Z");
const TWO_DAYS = 2 * DAY_MS;
const SECRET = "do-not-print";
const RUN = "alpha-7-builder-1";
const rootOfTest = () => realpathSync(tempFolderOfATest("limen-preview-"));

function put(root: string, attempt: number, age = TWO_DAYS, overrides: Partial<LocalRunFacts> = {}) {
	const run = `${SECRET}-7-builder-${attempt}`;
	const { folder, record } = createRunFolder(root, run);
	writeLocalRun(record, {
		repository: `octo/${SECRET}`,
		issue: 7,
		run,
		attempt,
		pid: 2 ** 22 + 1,
		branch: "run/7",
		defaultBranch: "main",
		base: "a",
		pushed: "b",
		branchOnRemote: true,
		started: NOW - age - DAY_MS,
		model: SECRET,
		sandbox: "none",
		...overrides,
	});
	markOver(folder.record, NOW - age);
	record.replaceWhole(RESULT_FILE, JSON.stringify({ outcome: "ready", summary: SECRET }));
	return folder;
}

async function rows(root: string) {
	const report = await retentionPreview(root, NOW);
	assert.equal(report.candidates, 0);
	assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
	return report.runs.sort((a, b) => a.attempt - b.attempt);
}

test("the watch and preview accept scoped and legacy records but leave a mismatched folder alone", async () => {
	const root = rootOfTest();
	const run = `${SECRET}-7-builder-1`;
	for (const owner of ["octo", "rook"]) {
		renameSync(put(root, 1).root, join(root, runFolderName(`${owner}/${SECRET}`, run)));
	}
	put(root, 1);
	const runs = await rows(root);
	assert.equal(new Set(runs.map((row) => row.id)).size, 3);
	assert.equal(runs.filter((row) => row.retain.startsWith("No durable proof")).length, 2);
	assert.equal(runs.filter((row) => row.retain.startsWith("Missing, unsafe")).length, 1);
	const { others, runs: found } = readRunsFolder(root);
	assert.equal(found.length, 2);
	const mismatch = runFolderName(`rook/${SECRET}`, run);
	assert.equal(others[0]?.name, mismatch);
	const all = readdirSync(root);
	removeOldRuns(root, NOW + 15 * DAY_MS, () => undefined);
	assert.deepEqual(readdirSync(root), all);
});

test("the exact 48-hour boundary describes only the local marker, independently for each retry", async () => {
	const root = rootOfTest();
	const ages = [TWO_DAYS + 1, TWO_DAYS, TWO_DAYS - 1, 0];
	for (const [index, age] of ages.entries()) {
		put(root, index + 1, age);
	}
	const runs = await rows(root);
	assert.deepEqual(
		runs.map((run) => run.overAgeMs),
		ages,
	);
	assert.deepEqual(
		runs.map((run) => run.markerAtLeast48h),
		[true, true, false, false],
	);
	assert.ok(runs.every((row) => row.publication === "unproven"));
	assert.match(runs[0]?.retain ?? "", /No durable proof/);
	assert.match(runs[1]?.retain ?? "", /No durable proof/);
	assert.match(runs[2]?.retain ?? "", /under 48 hours/);
});

test("no local marker proves a successful end, even with a handoff and a recorded push", async () => {
	const root = rootOfTest();
	const old = 20 * DAY_MS;
	put(root, 1, old, { pid: process.pid });
	put(root, 2, old, { pushing: "c" });
	put(root, 3, old, { branchOnRemote: false });
	rmSync(join(put(root, 4, old).record, RESULT_FILE));
	const failed = put(root, 5, old);
	writeFileSync(join(failed.record, ENGINE_OUTPUT_FILE), JSON.stringify({ publicationFailed: true, text: SECRET }));
	writeFileSync(join(failed.work, "unpublished"), SECRET);
	assert.deepEqual(
		(await rows(root)).map((row) => row.retain),
		[
			"Engine PID still live or inaccessible",
			"Push unresolved",
			"No recorded remote branch",
			"No regular handoff file",
			"No durable proof of publication and recovery",
		],
	);
});

function withOpenPullRequest(pushOnEvents = false) {
	const command = commandWorld("commit-and-finish", ["run:mac"], pushOnEvents);
	const { github } = command.world;
	github.pullRequests.push({
		...newPullRequestFields(8),
		head: "run/7",
		base: "main",
		title: "Add hello.txt",
		body: "Closes #7",
		author: github.writer.login,
		comments: [],
		commentAuthors: [],
	});
	return command;
}

async function publishedRun() {
	const { world, run } = withOpenPullRequest();
	assert.equal(await run(), 0);
	const root = realpathSync(world.runsRoot);
	const folder = world.folderOf(RUN);
	const facts = readLocalRun(folder.record);
	assert.ok(facts);
	const lookups = world.github.calls.filter(({ argv }) => argv.some((arg) => arg.endsWith("&head=octo:run/7")));
	assert.equal(lookups.length, 1);
	const preview = () => retentionPreview(root, Date.now() + TWO_DAYS);
	assert.equal((await retentionPreview(root)).runs[0]?.publication, "confirmed");
	return { world, run, root, folder, facts, preview, path: join(folder.record, PUBLICATION_RECEIPT) };
}

test("only the exact publication survives a restart and it still retains work and evidence", async () => {
	const { world, run, folder, facts, preview, path } = await publishedRun();
	const before = snapshot(folder.record);
	const published = await preview();
	assert.equal(published.runs[0]?.publication, "confirmed");
	assert.equal(published.candidates, 0);
	assert.match(published.runs[0]?.retain ?? "", /recovery/);
	assert.doesNotMatch(JSON.stringify(published), /octo|alpha|hello\.txt|[0-9a-f]{40}/);
	assert.deepEqual(snapshot(folder.record), before);
	const receipt = readFileSync(path, "utf8");
	assert.equal(Number(receipt.split(" ")[1]), runMarksOf(world.github, 7)[0]?.endedAt);
	assert.equal(facts.pushed, world.gitIn(world.bare, "rev-parse", "run/7"));
	assert.ok(receipt.length < 128);
	assert.doesNotMatch(receipt, /octo|alpha|hello\.txt|fake-model/);
	markOver(folder.record, facts.started);
	assert.equal((await preview()).runs[0]?.publication, "unproven", "over before completion");
	rmSync(join(folder.record, OVER_FILE));
	assert.equal((await preview()).runs[0]?.publication, "unproven");
	assert.equal(await run(), 0);
	assert.equal((await preview()).runs[0]?.publication, "confirmed");
	assert.equal(readFileSync(path, "utf8"), receipt);
	assert.equal(world.github.pullRequests[0]?.comments.length, 1);
	rmSync(path);
	writeFileSync(join(folder.work, PUBLICATION_RECEIPT), receipt);
	assert.equal(await run(), 0);
	assert.equal((await preview()).runs[0]?.publication, "unproven", "no backfill from work or the ended mark");
});

test("a valid receipt cannot confirm another repository's folder or another legacy run", async () => {
	const { root, folder, preview } = await publishedRun();
	for (const name of [runFolderName("rook/alpha", RUN), "alpha-7-builder-2"]) {
		const wrong = join(root, name);
		renameSync(folder.root, wrong);
		const report = await preview();
		assert.equal(report.runs[0]?.publication, "unproven");
		assert.equal(report.candidates, 0);
		renameSync(wrong, folder.root);
		assert.equal((await preview()).runs[0]?.publication, "confirmed");
	}
});

for (const shadowed of [false, true]) {
	test(`a creation needs a confirmed head and successful release (shadowed: ${shadowed})`, async () => {
		const { world, run, lines, parts } = commandWorld();
		const folder = world.folderOf(RUN);
		const git = (call: Parameters<typeof parts.git>[0]) => {
			if (shadowed && call.argv.at(-1)?.endsWith(":refs/heads/run/7")) {
				const head = world.gitIn(folder.code, "rev-parse", "HEAD");
				const other = world.gitIn(folder.code, "commit-tree", "HEAD^{tree}", "-p", "HEAD^", "-m", "Other commit");
				world.gitIn(folder.code, "branch", head, other);
			}
			return parts.git(call);
		};
		assert.equal(await run({ git }), 0);
		if (shadowed) {
			assert.match(lines.join("\n"), /the remote branch is not at the pushed commit/);
			assert.equal(world.github.pullRequests.length, 0);
		} else {
			assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
			assert.equal(world.github.pullRequests[0]?.comments.length, 1);
		}
		const head = world.gitIn(folder.code, "rev-parse", "HEAD");
		assert.equal(readLocalRun(folder.record)?.pushed, head);
		assert.equal(world.gitIn(world.bare, "rev-parse", "run/7") === head, !shadowed);
		assert.equal(parts.git({ cwd: world.bare, argv: ["cat-file", "-e", head] }).status === 0, !shadowed);
		const report = await retentionPreview(realpathSync(world.runsRoot), Date.now() + TWO_DAYS);
		assert.equal(report.runs[0]?.publication, shadowed ? "unproven" : "confirmed");
		assert.equal(report.candidates, 0);
		assert.equal(existsSync(join(folder.record, PUBLICATION_RECEIPT)), !shadowed);
	});
}

test("a failed receipt lookup after creation never retries publication", async () => {
	const { world, parts, run, lines } = commandWorld();
	let reads = 0;
	const gh = (call: Parameters<typeof parts.gh>[0]) => {
		if (call.argv.at(-1)?.endsWith("&head=octo:run/7") && world.github.pullRequests.length) {
			reads++;
			throw Error("unavailable");
		}
		return parts.gh(call);
	};
	assert.equal(await run({ gh }), 0);
	assert.equal(reads, 1);
	assert.ok(lines.includes(`published ${RUN}: ready`));
	assert.equal(world.github.pullRequests.length, 1);
	assert.equal(world.github.pullRequests[0]?.comments.length, 1);
	assert.equal(existsSync(join(world.folderOf(RUN).record, PUBLICATION_RECEIPT)), false);
});

for (const observed of ["different head", "no listed head", "matching head"] as const) {
	test(`publication skips the push (${observed}): only a matching remote revision confirms it`, async () => {
		const { world, run, facts, preview } = await publishedRun();
		const [pull] = world.github.pullRequests;
		assert.ok(pull);
		if (observed === "no listed head") {
			pull.state = "closed";
		}
		world.github.addComment(7, "Please change the file again.");
		const second = world.folderOf("alpha-7-builder-2");
		let head: string | undefined;
		const sleep = async () => {
			if (head !== undefined) {
				return;
			}
			const local = readLocalRun(second.record);
			assert.ok(local);
			await until(() => !processAlive(local.pid), "second engine exit", WAIT_FOR_A_CHILD_PROCESS_MS);
			assert.ok(existsSync(join(second.record, RESULT_FILE)));
			head = world.gitIn(second.code, "rev-parse", "HEAD");
			if (observed === "matching head") {
				world.gitIn(second.code, "push", "--quiet", "origin", local.branch);
			}
			writeFileSync(join(second.record, LOCAL_RUN_FILE), localRunText({ ...local, pushed: head }));
		};
		assert.equal(await run({ sleep }), 0);
		assert.ok(head && head !== facts.pushed);
		const matches = observed === "matching head";
		assert.equal(world.gitIn(world.bare, "rev-parse", facts.branch), matches ? head : facts.pushed);
		assert.equal(world.github.pullRequests.flatMap((each) => each.comments).length, matches ? 2 : 1);
		assert.equal(runMarksOf(world.github, 7)[1]?.publicationFailed, matches ? undefined : true);
		const report = await preview();
		assert.equal(report.candidates, 0);
		assert.equal(report.runs.find((row) => row.attempt === 1)?.publication, "confirmed");
		assert.equal(report.runs.find((row) => row.attempt === 2)?.publication, matches ? "confirmed" : "unproven");
	});
}

for (const conflict of ["with another head and no source repository", "closed at the same head"]) {
	test(`the selected pull request also appears ${conflict}: publish once without proof`, async () => {
		const { world, lines, run, parts } = withOpenPullRequest();
		let lookups = 0;
		const gh = (call: Parameters<typeof parts.gh>[0]) => {
			const answer = parts.gh(call);
			if (!call.argv.some((arg) => arg.endsWith("&head=octo:run/7"))) {
				return answer;
			}
			lookups++;
			const [[pull]] = JSON.parse(answer.stdout);
			const other =
				conflict === "closed at the same head"
					? { ...pull, state: "closed" }
					: { ...pull, head: { ref: "run/7", sha: "a".repeat(40), repo: null } };
			return ok([[pull], [other]]);
		};
		assert.equal(await run({ gh }), 0);
		assert.equal(lookups, 1);
		assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
		assert.equal(world.github.pullRequests[0]?.comments.length, 1);
		assert.equal(runMarksOf(world.github, 7).length, 1);
		const report = await retentionPreview(realpathSync(world.runsRoot), Date.now() + TWO_DAYS);
		assert.equal(report.runs[0]?.publication, "unproven");
		assert.equal(report.candidates, 0);
		assert.equal(existsSync(join(world.folderOf(RUN).record, PUBLICATION_RECEIPT)), false);
	});
}

test("a stale listing permits the update but gives no receipt for the pushed commit", async () => {
	const { world, run, lines, parts } = withOpenPullRequest();
	const { github, bare } = world;
	const [pull] = github.pullRequests;
	assert.ok(pull);
	pull.reportedHead = world.gitIn(bare, "rev-parse", "main");
	let listings = 0;
	let checks = 0;
	const gh = (call: Parameters<typeof parts.gh>[0]) => {
		if (call.argv.at(-1)?.endsWith("&head=octo:run/7")) {
			listings++;
		}
		return parts.gh(call);
	};
	const git = (call: Parameters<typeof parts.git>[0]) => {
		if (listings && call.argv.includes("ls-remote")) {
			checks++;
			assert.ok(call.argv.includes(lockReference(7)) && call.argv.includes("refs/heads/run/7"));
		}
		return parts.git(call);
	};
	assert.equal(await run({ gh, git }), 0);
	assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
	const head = world.gitIn(bare, "rev-parse", "run/7");
	assert.notEqual(head, pull.reportedHead);
	assert.equal(listings, 1);
	assert.equal(checks, 1);
	assert.equal(github.pullRequests.length, 1);
	assert.equal(pull.comments.length, 1);
	assert.ok(pull.comments[0]?.includes(`/commit/${head}`));
	const issue = github.comments.filter((each) => each.issue === 7);
	assert.equal(issue.length, 1);
	assert.ok(issue[0]?.body.startsWith("Pull request [#8](https://github.com/octo/alpha/pull/8) is updated"));
	assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
	const marks = runMarksOf(github, 7);
	assert.equal(marks.length, 1);
	assert.equal(marks[0]?.outcome, "ready");
	assert.equal(marks[0]?.publicationFailed, undefined);
	assert.deepEqual(readdirSync(world.runsRoot), [basename(world.folderOf(RUN).root)]);
	assert.equal(existsSync(join(world.folderOf(RUN).record, PUBLICATION_RECEIPT)), false);
});

test("a remote branch moved after the push stops the update", async () => {
	const { world, run, facts, preview } = await publishedRun();
	world.github.addComment(7, "Please change the file again.");
	let pushed: string | undefined;
	world.github.failWhen = (argv) => {
		if (argv.some((arg) => arg.endsWith("&head=octo:run/7"))) {
			pushed = world.gitIn(world.bare, "rev-parse", facts.branch);
			world.gitIn(world.bare, "update-ref", `refs/heads/${facts.branch}`, facts.pushed);
		}
		return undefined;
	};
	assert.equal(await run(), 0);
	assert.ok(pushed && pushed !== facts.pushed);
	assert.equal(world.github.pullRequests[0]?.comments.length, 1);
	assert.equal(runMarksOf(world.github, 7)[1]?.publicationFailed, true);
	assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
	assert.match(world.github.comments.at(-1)?.body ?? "", /remote branch is not at the pushed commit/);
	assert.equal((await preview()).runs.find((row) => row.attempt === 2)?.publication, "unproven");
});

test("a changed receipt, a link and even a byte-identical replacement are not proof", async () => {
	const { path, preview } = await publishedRun();
	const receipt = readFileSync(path, "utf8");
	for (const invalid of [receipt.slice(0, -2), receipt.replace(/\d{10,}/, "1"), receipt + SECRET, "x".repeat(129)]) {
		writeFileSync(path, invalid);
		const report = await preview();
		assert.equal(report.runs[0]?.publication, "unproven");
		assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
	}
	writeFileSync(path, receipt);
	assert.equal((await preview()).runs[0]?.publication, "confirmed");
	const other = `${path}.other`;
	linkSync(path, other);
	assert.equal((await preview()).runs[0]?.publication, "unproven");
	rmSync(path);
	symlinkSync(other, path);
	assert.equal((await preview()).runs[0]?.publication, "unproven");
	rmSync(path);
	writeFileSync(path, receipt, { mode: 0o600 });
	assert.equal((await preview()).runs[0]?.publication, "unproven");
});

test("the receipt belongs to one owner, issue, attempt, revision, start and folder", async () => {
	const { preview, root, facts, folder } = await publishedRun();
	const run = "alpha-7-builder-2";
	const retry = createRunFolder(root, run);
	writeLocalRun(retry.record, { ...facts, run, attempt: 2 });
	markOver(retry.folder.record, Date.now());
	for (const name of [PUBLICATION_RECEIPT, RESULT_FILE]) {
		retry.record.replaceWhole(name, readFileSync(join(folder.record, name), "utf8"));
	}
	const state = async (attempt = 1) => (await preview()).runs.find((row) => row.attempt === attempt)?.publication;
	assert.equal(await state(2), "unproven");
	assert.equal(await state(), "confirmed");
	const saved = `${folder.work}.saved`;
	renameSync(folder.work, saved);
	mkdirSync(folder.work);
	assert.equal(await state(), "unproven");
	renameSync(saved, folder.work);
	assert.equal(await state(), "confirmed");
	for (const change of [
		{ repository: "other/alpha" },
		{ issue: 8 },
		{ attempt: 2 },
		{ started: facts.started - 1 },
		{ pushed: "c".repeat(40) },
		{ pushing: facts.pushed },
		{ branchOnRemote: false },
	]) {
		writeFileSync(join(folder.record, LOCAL_RUN_FILE), localRunText({ ...facts, ...change }));
		assert.equal(await state(), "unproven", Object.keys(change).join());
	}
	const original = join(folder.record, LOCAL_RUN_FILE);
	renameSync(original, `${original}.old`);
	writeFileSync(original, localRunText(facts));
	assert.equal(await state(), "unproven", "replacing the record does not restore its identity");
});

test("a push cannot erase conflicting attempts in the tick's local read", async () => {
	const { world, lines, run } = withOpenPullRequest();
	const folder = world.folderOf(RUN);
	const sleep = async () => {
		const local = readLocalRun(folder.record);
		assert.ok(local);
		await until(() => !processAlive(local.pid), "engine exit", WAIT_FOR_A_CHILD_PROCESS_MS);
		if (!local.branchOnRemote) {
			const conflicting = localRunText(local).replace("{", '{"attempt":8,');
			writeFileSync(join(folder.record, LOCAL_RUN_FILE), conflicting);
		}
	};
	assert.equal(await run({ sleep }), 0);
	assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
	assert.equal(world.github.pullRequests[0]?.comments.length, 1);
	assert.equal(readLocalRun(folder.record)?.branchOnRemote, true);
	assert.equal(existsSync(join(folder.record, PUBLICATION_RECEIPT)), false);
	const report = await retentionPreview(realpathSync(world.runsRoot));
	assert.equal(report.runs[0]?.publication, "unproven");
});

for (const [replaced, when] of [
	["handoff", "before the lock move"],
	["record", "during the lock move"],
	["local facts", "during the branch push"],
	["run", "during the branch push"],
	["work", "during the branch push"],
	["handoff", "during the branch push"],
] as const) {
	test(`replacing ${replaced} ${when} leaves publication unproven`, async () => {
		const { world, lines, run, parts } = withOpenPullRequest(when === "before the lock move");
		const folder = world.folderOf(RUN);
		const result = join(folder.record, RESULT_FILE);
		const saved = join(world.base, "saved");
		function replace() {
			const local = readLocalRun(folder.record);
			assert.ok(local);
			const other = { ...local, repository: "other/alpha", run: "alpha-7-builder-8", attempt: 8 };
			if (replaced === "work") {
				renameSync(folder.work, saved);
				mkdirSync(folder.work);
				return;
			}
			if (replaced === "local facts") {
				const path = join(folder.record, LOCAL_RUN_FILE);
				renameSync(path, saved);
				writeFileSync(path, localRunText(other));
				return;
			}
			if (replaced === "run") {
				renameSync(folder.root, saved);
				createRunFolder(world.runsRoot, basename(folder.root));
			} else if (replaced === "record") {
				renameSync(folder.record, saved);
				mkdirSync(folder.record);
				writeFileSync(join(folder.record, LOCAL_RUN_FILE), localRunText(other));
			} else {
				renameSync(result, saved);
			}
			writeFileSync(result, JSON.stringify({ role: "builder", outcome: "ready", summary: "Replacement" }));
		}
		const git = (call: Parameters<typeof parts.git>[0]) => {
			const answer = parts.git(call);
			const last = call.argv.at(-1);
			const at = {
				"before the lock move": last === "refs/heads/run/7",
				"during the lock move": last?.endsWith(`:${lockReference(7)}`),
				"during the branch push": last?.endsWith(":refs/heads/run/7"),
			};
			if (answer.status === 0 && at[when] && existsSync(result) && !existsSync(saved)) {
				replace();
			}
			return answer;
		};
		const sleep = async () => {
			const local = readLocalRun(folder.record);
			assert.ok(local);
			await until(() => !processAlive(local.pid), "engine exit", WAIT_FOR_A_CHILD_PROCESS_MS);
		};
		assert.equal(await run({ git, sleep }), 0);
		assert.ok(existsSync(saved));
		assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
		assert.equal(readLocalRun(folder.record)?.attempt, 1);
		assert.equal(world.github.pullRequests[0]?.comments.length, 1);
		const report = await retentionPreview(realpathSync(world.runsRoot), Date.now() + TWO_DAYS);
		assert.equal(report.runs[0]?.publication, "unproven");
		assert.equal(report.candidates, 0);
		assert.equal(existsSync(join(folder.record, PUBLICATION_RECEIPT)), false);
	});
}

for (const fault of ["refused release", "receipt write failed", "handoff replaced"] as const) {
	test(`${fault}: the watch result stays published once but the preview has no proof`, async () => {
		const { world, lines, run, parts } = withOpenPullRequest();
		const folder = world.folderOf(RUN);
		const git = (call: Parameters<typeof parts.git>[0]) => {
			if (call.argv.at(-1) === `:${lockReference(7)}`) {
				if (fault === "refused release") {
					world.gitIn(world.bare, "update-ref", "-d", lockReference(7));
				} else if (fault === "handoff replaced") {
					writeFileSync(join(folder.record, RESULT_FILE), JSON.stringify({ outcome: "blocked" }));
				} else {
					mkdirSync(join(folder.record, `.${PUBLICATION_RECEIPT}.tmp`));
				}
			}
			return parts.git(call);
		};
		assert.equal(await run({ git }), 0);
		assert.equal(await run(), 0);
		assert.ok(lines.includes(`published ${RUN}: ready`));
		assert.equal(world.github.pullRequests[0]?.comments.length, 1);
		assert.equal(world.github.comments.filter((comment) => comment.issue === 7).length, 1);
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac"]);
		const report = await retentionPreview(realpathSync(world.runsRoot), Date.now() + TWO_DAYS);
		assert.equal(report.runs[0]?.publication, "unproven");
		assert.equal(report.candidates, 0);
	});
}

test("a rollback keeps the repository ID in place without inventing one for earlier runs", () => {
	const root = rootOfTest();
	const folder = put(root, 1);
	const legacy = readLocalRun(folder.record);
	assert.ok(legacy);
	assert.equal(Object.hasOwn(legacy, "repositoryId"), false);
	const file = join(folder.record, LOCAL_RUN_FILE);
	for (const fixture of [
		legacy,
		{ ...legacy, repositoryId: 123, prCreateAttempted: true },
		{ ...legacy, review: { pullRequest: 8, commit: "b" }, repositoryId: 123 },
	]) {
		const original = `${JSON.stringify(fixture, null, 2)}\n`;
		writeFileSync(file, original);
		const read = readLocalRun(folder.record);
		assert.ok(read);
		assert.equal(localRunText(read), original);
	}
});

test("inventory-only distinguishes missing and unsupported receipts without reading unmatched trees", async () => {
	const root = rootOfTest();
	put(root, 1);
	put(root, 2, TWO_DAYS, { prCreateAttempted: true });
	writeFileSync(join(put(root, 3).record, PUBLICATION_RECEIPT), "v1 unsupported\n");
	writeFileSync(join(put(root, 4).record, PUBLICATION_RECEIPT), "v3 broken\n");
	mkdirSync(join(root, `${SECRET}-7-former-5`));
	const before = snapshot(root);
	const report = await retentionPreview(root, NOW, false);
	assert.deepEqual(report.coverage, { matched: 4, unmatched: 1, hidden: 0 });
	assert.equal(report.unmatched[0]?.retain, "Unsupported role or attempt");
	assert.deepEqual(
		report.runs.sort((a, b) => a.attempt - b.attempt).map((row) => row.receipt),
		["absent", "builder-creation-no-receipt", "unsupported-format", "mismatch"],
	);
	assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
	assert.deepEqual(snapshot(root), before);
});

test("missing, partial, future and oversized evidence cannot supply a completion time", async () => {
	const root = rootOfTest();
	rmSync(join(put(root, 1).record, OVER_FILE));
	writeFileSync(join(put(root, 2).record, OVER_FILE), "2026-12-01");
	put(root, 3, -1);
	writeFileSync(join(put(root, 4).record, LOCAL_RUN_FILE), `{${SECRET}`);
	writeFileSync(join(put(root, 5).record, LOCAL_RUN_FILE), " ".repeat(70_000));
	rmSync(put(root, 6).record, { recursive: true });
	const runs = await rows(root);
	assert.deepEqual(
		runs.map((row) => row.overAgeMs),
		[null, null, null, TWO_DAYS, TWO_DAYS, null],
	);
	assert.ok(runs.slice(3).every((row) => row.retain.includes("record")));
	assert.equal(runs[5]?.record, null);
});

function snapshot(root: string) {
	return ["", ...readdirSync(root, { recursive: true, encoding: "utf8" }).sort()].map((name) => {
		const path = join(root, name);
		const { ino, mode, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
		return { name, ino, mode, mtimeNs, ctimeNs, content: lstatSync(path).isFile() ? readFileSync(path) : null };
	});
}

test("the standalone preview reports work apart from evidence and changes no file, lock or marker", () => {
	const root = rootOfTest();
	const { work, record } = put(root, 1, 20 * DAY_MS);
	mkdirSync(join(work, "a", "b"), { recursive: true });
	writeFileSync(join(work, "a", "b", SECRET), "12345");
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), SECRET);
	writeFileSync(join(root, WATCH_LOCK_FILE), SECRET);
	writeFileSync(join(root, ".drain"), "");
	put(join(root, ".shared"), 2);
	const bytes = readdirSync(record).reduce((sum, file) => sum + lstatSync(join(record, file)).size, 0);
	const before = snapshot(root);
	const child = spawnSync(process.execPath, ["bin/retention-preview.ts"], {
		env: { LIMEN_RUNS_DIR: root },
		encoding: "utf8",
	});
	assert.equal(child.status, 0, child.stderr);
	assert.doesNotMatch(child.stdout + child.stderr, new RegExp(SECRET));
	const report = JSON.parse(child.stdout);
	assert.equal(report.dryRun, true);
	assert.equal(report.watchLockObserved, true);
	assert.equal(report.candidates, 0);
	assert.equal(report.runs.length, 1);
	assert.deepEqual(report.observed.work, { bytes: "5", partial: false });
	assert.deepEqual(report.observed.record, { bytes: String(bytes), partial: false });
	assert.match(report.sizes, /not reclaimable/);
	assert.deepEqual(snapshot(root), before);
});

test("no root component, run, workspace, record or evidence file can redirect inspection", async () => {
	const parent = rootOfTest();
	const root = join(parent, "runs");
	const outside = put(join(parent, "outside"), 1);
	writeFileSync(join(outside.work, SECRET), SECRET);
	const alias = join(parent, "alias");
	symlinkSync(parent, alias);
	await assert.rejects(retentionPreview(alias));
	await assert.rejects(retentionPreview(join(alias, "outside")));
	await assert.rejects(retentionPreview("/"));
	await assert.rejects(retentionPreview(""));
	mkdirSync(root);
	symlinkSync(outside.root, join(root, "alpha-7-builder-1"));
	const replace = (path: string, target: string) => {
		rmSync(path, { recursive: true });
		symlinkSync(target, path);
	};
	replace(put(root, 2).work, outside.work);
	replace(put(root, 3).record, outside.record);
	replace(join(put(root, 4).record, OVER_FILE), join(outside.record, OVER_FILE));
	const hard = join(put(root, 5).record, OVER_FILE);
	rmSync(hard);
	linkSync(join(outside.record, OVER_FILE), hard);
	const nested = put(root, 6);
	symlinkSync(outside.work, join(nested.work, "link"));
	symlinkSync(nested.work, join(nested.work, "cycle"));
	const runs = await rows(root);
	assert.equal(runs[0]?.work, null);
	assert.equal(runs[1]?.work, null);
	assert.equal(runs[2]?.record, null);
	assert.equal(runs[3]?.overAgeMs, null);
	assert.equal(runs[4]?.overAgeMs, null);
	assert.equal(runs[5]?.work?.bytes, "0");
});

test("a concurrent swap cannot turn an open folder into a walk of the link target", async () => {
	const root = rootOfTest();
	const outside = rootOfTest();
	const work = join(root, "work");
	mkdirSync(work);
	writeFileSync(join(outside, SECRET), SECRET);
	utimesSync(root, 1, 1);
	let seen: string | undefined;
	const { changed } = await inRunsRoot(root, (parent) => {
		assert.throws(() =>
			inFolder(parent, "work", (folder) => {
				renameSync(work, join(root, "moved"));
				symlinkSync(outside, work);
				seen = estimate(folder, () => true).bytes;
			}),
		);
	});
	assert.equal(changed, true);
	assert.equal(seen, "0");
});

test("depth, entry and volume boundaries produce partial estimates, not a walk beyond the limit", async () => {
	const root = rootOfTest();
	const { work } = put(root, 1);
	const deep = join(work, "d/".repeat(50));
	mkdirSync(deep, { recursive: true });
	writeFileSync(join(deep, "file"), SECRET);
	assert.deepEqual((await rows(root))[0]?.work, { bytes: "0", partial: true });
	await inRunsRoot(root, (folder) => {
		assert.equal(estimate(folder, () => false).partial, true);
		assert.equal(estimate({ ...folder, device: -1n }, () => true).partial, true);
	});
});
