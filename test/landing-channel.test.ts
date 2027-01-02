import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { test } from "node:test";
import { landingChannel } from "../host/landing-channel.ts";
import { type LandingTools, landingTools } from "../host/landing-tools.ts";
import { failed } from "./fake-gh.ts";
import { repositoryWith } from "./project-repository.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const ready = '{"ready":true}\n';
const read = (id: number) => JSON.stringify({ id, name: "read_file", args: { path: "test" } });

function connected(run: LandingTools["run"]) {
	const requests = new PassThrough();
	const responses = new PassThrough();
	const replies: string[] = [];
	responses.setEncoding("utf8");
	responses.on("data", (text: string) => replies.push(text));
	const session = landingChannel({ tools: [], run }, new AbortController().signal);
	session.channel(Duplex.from({ readable: requests, writable: responses }));
	return { requests, replies, session };
}

test("an absent adapter, invalid handshake, duplicate request or partial answer cannot authorize a decision", async () => {
	for (const lines of [
		"",
		`${read(1)}\n`,
		`${ready}${ready}`,
		`${ready}{`,
		`${ready}{"failed":true}\n`,
		`${ready}${read(1)}\n${read(1)}\n`,
		`${ready}${"a".repeat(16_385)}`,
	]) {
		const { requests, session } = connected(async () => "ok");
		requests.end(lines);
		await assert.rejects(session.confirm(), /could not be verified/);
	}
});

test("the host accounts for each request and caps responses even if an adapter sends them all together", async () => {
	for (const count of [30, 31]) {
		let runs = 0;
		const { requests, replies, session } = connected(async () => {
			runs++;
			return "x".repeat(16 * 1024);
		});
		requests.write(ready.slice(0, 4));
		requests.end(ready.slice(4) + Array.from({ length: count }, (_, n) => `${read(n + 1)}\n`).join(""));
		if (count === 30) {
			await session.confirm();
			assert.match(replies.join(""), /Evidence budget reached/);
		} else {
			await assert.rejects(session.confirm());
		}
		assert.equal(runs, 8);
	}
});

test("a revoked grant invalidates the response rather than returning evidence or accepting a decision", async () => {
	const { folder } = repositoryWith({ test: "Read only while granted" });
	let checks = 0;
	const investigation = toolsAt(folder, () => {
		if (++checks === 2) {
			throw Error("grant revoked");
		}
	});
	const { requests, replies, session } = connected(investigation.run);
	requests.end(`${ready}${read(1)}\n`);
	await assert.rejects(session.confirm());
	assert.equal(checks, 2);
	assert.doesNotMatch(replies.join(""), /Read only while granted/);
});

function toolsAt(folder: string, confirm = () => {}, onRead = () => {}) {
	const engine = {
		binary: "unused",
		provider: "test",
		model: "test",
		thinking: "low",
		bridge: { path: undefined, providers: [] },
		environment: { MODEL_AUTH: "sensitive-fixture" },
	};
	const calls: string[] = [];
	const gh = ({ argv }: { argv: readonly string[] }) => {
		calls.push(argv.join(" "));
		onRead();
		return failed("unavailable");
	};
	const options = {
		host: { gh, repository: "octo/alpha", engine },
		repositoryId: 7,
		issues: [4, 5],
		libraries: [],
		confirm,
	};
	return { ...landingTools(folder, options), calls };
}

test("queued reads yield to cancellation instead of occupying the next watch tick", async () => {
	let count = 0;
	const { requests, session } = connected(async () => {
		count++;
		setImmediate(session.close);
		return "done";
	});
	requests.end(`${ready}${read(1)}\n${read(2)}\n`);
	await assert.rejects(session.confirm());
	assert.equal(count, 1);
});

test("discussion requests share ten seconds across issues without charging the model's thinking time", async (t) => {
	let now = 0;
	const { folder } = repositoryWith({ test: "fixture" });
	const { run, calls } = toolsAt(folder, undefined, () => {
		now += 5000;
	});
	t.mock.method(performance, "now", () => now);
	const signal = new AbortController().signal;
	for (const issue of [4, 5, 4]) {
		await run("issue_discussion", { issue }, signal);
		now += 20_000;
	}
	assert.equal(calls.length, 2);
});

test("the host enforces the advertised tools, file roots, discussion scope and secret redaction", async () => {
	const { folder } = repositoryWith({ "goal.md": "Cross here. sensitive-fixture" });
	const outside = join(tempFolderOfATest("limen-hidden-"), "file");
	writeFileSync(outside, "never include this");
	symlinkSync(outside, join(folder, "unrelated"));
	const { tools, run, calls } = toolsAt(folder);
	const signal = new AbortController().signal;
	for (const name of ["write", "edit", "job", "knowledge_read", "local_scout", "web_search", "ripgrep"]) {
		await assert.rejects(run(name, {}, signal), /Unknown landing tool/);
	}
	assert.doesNotMatch(await run("read_file", { path: "unrelated" }, signal), /never include/);
	assert.match(await run("read_file", { path: ".git/config" }, signal), /Failed/);
	assert.match(await run("search_text", { text: "Cross" }, signal), /Cross here. \[removed\]/);
	assert.match(await run("issue_discussion", { issue: 6 }, signal), /not part/);
	assert.equal(calls.length, 0);
	assert.match(await run("issue_discussion", { issue: 5 }, signal), /unavailable/);
	assert.equal(calls.length, 1);
	if (tools.some(({ name }) => name === "bash")) {
		assert.equal(
			await run("bash", { command: "git show HEAD:goal.md", timeout: 120 }, signal),
			"Cross here. [removed]",
		);
	}
});
