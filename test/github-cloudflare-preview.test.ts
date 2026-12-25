import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudflarePreview } from "../github/cloudflare-preview.ts";
import type { Call, Exec } from "../host/exec.ts";
import { watchCommand } from "../host/watch.ts";
import { failed, ok, okText } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const commit = "c0ffee0".padEnd(40, "a");
const review = { pullRequest: 71, commit };
const url = "https://1234abcd-demo.testaccount.workers.dev";
const other = "https://1234abcf-demo.testaccount.workers.dev";
const source = (pull: number) => `https://github.com/${ALPHA}/pull/${pull}#issuecomment-456`;
const user = { type: "Bot", login: "cloudflare-workers-and-pages[bot]", id: 73139402 };
const app = { id: 85455, slug: "cloudflare-workers-and-pages" };
const row = {
	commit_hash: commit,
	status: "Deployed",
	deployment_urls: [url],
	deployment_state: "Preview URL unavailable",
	preview_link: "https://dash.cloudflare.com/example",
};
const metadata = { version: 2, worker_name: "demo", worker_link: row.preview_link, rows: [row] };
const cells = (href: string, hash = commit) =>
	`      <td><a href="${href}">Preview</a></td>\n      <td>${hash.slice(0, 7)}</td>`;
const body = (data: object, visible = cells(url)) =>
	[
		`[cloudflare-bot-data]: #${Buffer.from(JSON.stringify(data)).toString("base64")}`,
		"",
		"<table>",
		"<tr>",
		visible,
		"</tr>",
		"</table>",
	].join("\n");
const comment = {
	user,
	performed_via_github_app: app,
	id: 456,
	html_url: source(review.pullRequest),
	body: body(metadata),
};
const read = (comments: unknown[]) => cloudflarePreview({ repository: ALPHA, gh: () => ok(comments) }, review);

test("the GitHub App and Bot must both identify Cloudflare on this PR", () => {
	for (const change of [
		{ user: { ...user, type: "User" } },
		{ user: { ...user, id: 555 } },
		{ user: { ...user, login: "other[bot]" } },
		{ performed_via_github_app: null },
		{ performed_via_github_app: { ...app, id: 100 } },
		{ performed_via_github_app: { ...app, slug: "other" } },
		{ html_url: source(72) },
		{ id: -1 },
	]) {
		assert.equal(read([{ ...comment, ...change }]), undefined);
	}
});

test("one exact full SHA in the bot data must agree with the visible Preview and commit cells", () => {
	const stale = { ...row, commit_hash: `${commit.slice(0, 7)}${"b".repeat(33)}` };
	const both = { ...metadata, rows: [stale, row] };
	const expected = { url, source: comment.html_url };
	assert.deepEqual(read([{ ...comment, body: body(both) }]), expected);
	assert.deepEqual(read([{ ...comment, user: { ...user, type: "User" } }, comment]), expected);
	for (const invalid of [
		cells(url),
		`prose\n${comment.body}`,
		comment.body.replace("#", "#!"),
		body({ ...metadata, version: 1 }),
		body({ ...metadata, worker_name: "another" }),
		body({ ...metadata, rows: [stale] }),
		body({ ...metadata, rows: [{ ...row, commit_hash: commit.slice(0, 7) }] }),
		body({ ...metadata, rows: [{ ...row, status: "Failed" }] }),
		body({ ...metadata, rows: [row, row] }),
		body({ ...metadata, rows: [{ ...row, deployment_urls: [url, other] }] }),
		body(metadata, ""),
		body(metadata, `<!-- ${cells(url)} -->`),
		body(metadata, `<!--\n${cells(url)}\n-->`),
		comment.body.replace("<table>", "<!--\n<table>").replace("</table>", "</table>\n-->"),
		comment.body.replace("<tr>", "").replace("</tr>", ""),
		comment.body.replace("<table>", "```").replace("</table>", "```"),
		body(metadata, cells(other)),
		body(metadata, cells(url, "abcdef0")),
		body(metadata, `${cells(url)}\n${cells(other)}`),
	]) {
		assert.equal(read([{ ...comment, body: invalid }]), undefined, invalid);
	}
	assert.equal(read([comment, comment]), undefined);
});

test("neither dashboard, branch alias nor unsafe URL can be a deployment even when the cells agree", () => {
	for (const unsafe of [
		row.preview_link,
		url.replace("https", "http"),
		url.replace("1234abcd-", ""),
		url.replace("1234abcd", "staging"),
		url.replace("demo", "another"),
		url.replace("demo.", "demo.extra."),
		`${url}.invalid`,
		`${url}@example.com`,
		`${url}:443`,
		`${url}/path`,
		`${url}?secret=token`,
		`${url}#fragment`,
		`${url}\n@someone`,
	]) {
		const data = { ...metadata, rows: [{ ...row, deployment_urls: [unsafe] }] };
		assert.equal(read([{ ...comment, body: body(data, cells(unsafe)) }]), undefined, unsafe);
	}
});

test("one bounded read, none for owner tasks or short commits, and no preview on a failed or incomplete read", () => {
	const calls: Call[] = [];
	const gh: Exec = (call) => {
		calls.push(call);
		return ok([comment]);
	};
	const host = { repository: ALPHA, gh };
	assert.equal(cloudflarePreview({ ...host, taskOwnerId: 7 }, review), undefined);
	assert.equal(cloudflarePreview(host, { ...review, commit: commit.slice(0, 7) }), undefined);
	assert.deepEqual(cloudflarePreview(host, review), { url, source: comment.html_url });
	assert.deepEqual(calls, [{ argv: ["api", `repos/${ALPHA}/issues/71/comments?per_page=100`], timeoutMs: 3000 }]);
	assert.equal(read([]), undefined);
	assert.equal(read([comment, ...Array(99).fill({ user: { type: "User" } })]), undefined);
	for (const answer of [failed("Not found"), okText("not json"), ok({}), ok([{ ...comment, body: 100 }])]) {
		assert.equal(cloudflarePreview({ ...host, gh: () => answer }, review), undefined);
	}
});

test(
	"the issue gets the preview for a rejection; a read error on the repair cannot stop approval or merge",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const run = reviewWorld(api, "Fake reviewer: request-changes 1");
		const { world, github } = run;
		let reads = 0;
		const gh: Exec = (call) => {
			const pull = github.pullRequests[0]?.number;
			if (!pull || call.argv[1] !== `repos/${ALPHA}/issues/${pull}/comments?per_page=100`) {
				return world.parts.gh(call);
			}
			if (++reads > 1) {
				throw new Error("optional lookup timed out");
			}
			const head = run.headOfTheBranch() ?? "";
			const data = { ...metadata, rows: [{ ...row, commit_hash: head }] };
			return ok([{ ...comment, html_url: source(pull), body: body(data, cells(url, head)) }]);
		};
		run.stopWhen(run.endedOrAsked);
		try {
			assert.equal(await watchCommand([], { ...world.parts, gh }, world.controller.signal), 0);
			assert.equal(reads, 2);
			const [rejection, approval] = run.reviewsByTheReviewer();
			const pull = github.pullRequests[0];
			assert.ok(pull && rejection && approval);
			assert.equal(pull.mergedHead, approval.commit_id);
			const withPreview = github.comments.filter((item) => item.body.includes(url));
			assert.equal(withPreview.length, 1);
			assert.equal(withPreview[0]?.issue, ISSUE);
			const end = withPreview[0]?.body ?? "";
			assert.match(end, /Changes requested/);
			assert.ok(end.includes(source(pull.number)) && end.includes(rejection.commit_id));
			assert.doesNotMatch(end, /cloudflare-bot-data|dash.cloudflare.com/);
			assert.doesNotMatch(world.lines.join("\n"), /optional lookup timed out/);
		} finally {
			run.stopTheEngines();
		}
	},
);
