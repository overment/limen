import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pollRepository } from "../github/poll.ts";
import { execOf } from "../host/exec.ts";
import { nearbyWorkBlock } from "../host/nearby-work.ts";
import { readProjectPicture } from "../host/project-snapshot.ts";
import { gitHubWith, pullRequest, R } from "./poll-world.ts";
import { edges, issues, now } from "./project-picture-example.ts";
import { commitFiles, gitIn } from "./project-repository.ts";

const published = (pr: number, issue: number, oid: string) =>
	pullRequest(pr, { headRefName: `run/${issue}`, headRefOid: oid, headRef: { target: { oid } } });

export function disposableCheckout(root: string) {
	const cloneUrl = join(root, "demo");
	const code = join(root, "code");
	gitIn(root, "init", "-q", "--initial-branch=main", cloneUrl);
	const base = commitFiles(cloneUrl, { "private\nfile": "old" });
	gitIn(cloneUrl, "switch", "-qc", "run/7");
	const head = commitFiles(cloneUrl, { "private\nfile": "new" });
	gitIn(cloneUrl, "switch", "-qc", "run/3", "main");
	const other = commitFiles(cloneUrl, { "private\nfile": null, second: "other" });
	gitIn(cloneUrl, "switch", "-q", "main");
	gitIn(root, "clone", "-q", "-b", "run/7", cloneUrl, code);
	const checkout = {
		defaultBranch: "main",
		remoteHeads: new Map([
			["main", base],
			["run/3", other],
			["run/7", head],
		]),
	};
	const scope = {
		repository: R,
		repositoryId: 76543,
		current: 7,
		observedAt: now,
		code,
		cloneUrl,
		defaultBranch: "main",
		base,
		head,
		revision: "grant-1",
	};
	return { scope, checkout, pulls: [published(18, 7, head), published(23, 3, other)] };
}

export function projectRead(world: ReturnType<typeof disposableCheckout>) {
	const { scope, pulls } = world;
	const host = { repository: R, markAuthor: "limen-builder-octo[bot]", branchesToConfirm: new Set<number>() };
	const github = gitHubWith(issues, pulls);
	const poll = pollRepository(github.gh, R);
	const work = { poll, observedAt: now, headContradicted: () => false, locks: { ofARun: new Map(), bad: new Map() } };
	const dependencies = {
		repositoryId: scope.repositoryId,
		observedAt: now,
		complete: true,
		edges: structuredClone(edges),
	};
	const input = { host, work, git: execOf("git"), scope: { ...scope }, dependencies };
	return { input, calls: github.calls };
}

if (import.meta.main) {
	const root = mkdtempSync(join(tmpdir(), "project-picture-"));
	try {
		const world = disposableCheckout(root);
		const { input, calls } = projectRead(world);
		const nearby = nearbyWorkBlock(input.work, input.host, world.checkout, 7, now).join("\n");
		const { picture, ...cost } = readProjectPicture(
			input,
			() => world.scope,
			() => now,
		);
		console.log(`${nearby}\n\n${picture}`);
		console.log({ nearbyBytes: Buffer.byteLength(nearby), githubReads: calls.length, ...cost });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
