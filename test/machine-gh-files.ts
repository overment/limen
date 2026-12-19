import { createHash } from "node:crypto";
import type { Answer, Call } from "../host/exec.ts";
import { failed, ok } from "./fake-gh.ts";

type FakePullRequest = {
	readonly number: number;
	readonly head: string;
	readonly base: string;
	readonly title: string;
	readonly body: string;
	readonly files: Readonly<Record<string, string>>;
	state: "open" | "closed";
};
export type FakeContents = {
	files: Record<string, string>;
	links: string[];
	pullRequests: FakePullRequest[];
	trees: Map<string, Record<string, string>>;
	commits: Map<string, string>;
	refs: Map<string, string>;
	answersOfTheContentsApi: Map<string, unknown>;
};

export const fakeContents = (files: Record<string, string> = {}): FakeContents => ({
	files: { ...files },
	links: [],
	pullRequests: [],
	trees: new Map(),
	commits: new Map(),
	refs: new Map(),
	answersOfTheContentsApi: new Map(),
});

const blobOf = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

export function fileOfTheContentsApi(path: string, file: string | Uint8Array, linkText?: string) {
	const bytes = Buffer.from(file);
	const sha = blobOf(Buffer.from(linkText ?? bytes));
	return { type: "file", path, sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") };
}

const methodOf = (call: Call) => call.argv[call.argv.indexOf("--method") + 1] ?? "GET";
const bodyOf = (call: Call): Record<string, unknown> => JSON.parse(call.stdin ?? "{}");

function topLevel(contents: FakeContents, ruleFile: string | undefined) {
	const paths = [...Object.keys(contents.files), ...(ruleFile === undefined ? [] : [".github/limen.json"])];
	const names = new Map(paths.map((path) => [path.split("/")[0] ?? "", path.includes("/") ? "dir" : "file"]));
	for (const link of contents.links) {
		names.set(link, "symlink");
	}
	return [...names].map(([name, type]) => ({ name, type }));
}

function fileAnswer(contents: FakeContents, path: string): Answer {
	if (contents.links.includes(path)) {
		return ok({ type: "symlink", path, target: "elsewhere.md" });
	}
	const text = contents.files[path];
	if (text === undefined) {
		return failed("Not Found", 404);
	}
	return ok(fileOfTheContentsApi(path, text));
}

function gitAnswer(contents: FakeContents, tail: string, call: Call): Answer {
	const body = bodyOf(call);
	if (tail === "/git/trees") {
		const sha = `tree-${contents.trees.size + 1}`;
		const entries = Array.isArray(body.tree) ? body.tree : [];
		contents.trees.set(sha, Object.fromEntries(entries.map((entry) => [entry.path, entry.content])));
		return ok({ sha });
	}
	if (tail === "/git/commits") {
		const sha = `commit-${contents.commits.size + 1}`;
		contents.commits.set(sha, String(body.tree));
		return ok({ sha });
	}
	if (tail === "/git/refs") {
		const ref = String(body.ref).replace("refs/heads/", "");
		if (contents.refs.has(ref)) {
			return failed("Reference already exists", 422);
		}
		contents.refs.set(ref, String(body.sha));
		return ok({ ref: body.ref });
	}
	const moved = /^\/git\/refs\/heads\/(.+)$/.exec(tail)?.[1];
	if (moved !== undefined && methodOf(call) === "PATCH") {
		contents.refs.set(moved, String(body.sha));
		return ok({ ref: moved });
	}
	return failed(`the fake gh does not know ${tail}`);
}

function openPullRequest(contents: FakeContents, call: Call): Answer {
	const body = bodyOf(call);
	const head = String(body.head);
	const commit = contents.refs.get(head) ?? "";
	const files = contents.trees.get(contents.commits.get(commit) ?? "") ?? {};
	const number = 100 + contents.pullRequests.length + 1;
	const pull = { number, head, base: String(body.base), title: String(body.title), body: String(body.body) };
	contents.pullRequests.push({ ...pull, files, state: "open" });
	return ok({ number, html_url: `https://github.example/pull/${number}` });
}

export function contentsAnswer(contents: FakeContents, ruleFile: string | undefined, tail: string, call: Call) {
	if (tail === "/contents/" || tail === "/contents") {
		return ok(topLevel(contents, ruleFile));
	}
	if (tail.startsWith("/contents/")) {
		return fileAnswer(contents, tail.slice("/contents/".length));
	}
	if (tail.startsWith("/branches/")) {
		return ok({
			name: tail.slice("/branches/".length),
			commit: { sha: "head-1", commit: { tree: { sha: "tree-0" } } },
		});
	}
	if (tail.startsWith("/git/")) {
		return gitAnswer(contents, tail, call);
	}
	if (tail === "/pulls" && methodOf(call) === "POST") {
		return openPullRequest(contents, call);
	}
	const head = /^\/pulls\?state=open.*&head=[^:]+:(.+)$/.exec(tail)?.[1];
	if (head !== undefined) {
		const open = contents.pullRequests.filter((pull) => pull.state === "open" && pull.head === head);
		return ok([open.map(({ number }) => ({ number, html_url: `https://github.example/pull/${number}` }))]);
	}
	return undefined;
}
