import { pollRepository } from "../github/poll.ts";
import { nearbyWorkBlock } from "../host/nearby-work.ts";
import { type PictureSource, projectPicture } from "../host/project-picture.ts";
import { AT, gitHubWith, HEAD, issue, pullRequest, R } from "./poll-world.ts";

export const now = Date.parse(AT);
export const base = "b".repeat(40);
export const other = "c".repeat(40);
export const title = (number: number, text: string) => ({
	...issue(number),
	title: text,
	author: { __typename: "User", id: "owner", login: "owner" },
	lastEditedAt: null,
	timelineItems: { totalCount: 0, nodes: [] },
});
export const decision = { ...title(2, "Choose a policy"), labels: { nodes: [{ name: "needs-owner" }] } };
export const branch = title(3, "Save drafts");
export const issues = [issue(7), decision, branch];
export const pulls = [
	pullRequest(18, { headRefName: "run/7" }),
	pullRequest(23, { headRefName: "run/3", headRefOid: other, headRef: { target: { oid: other } } }),
];
export const edges = [
	[76543, 7, 2],
	[76543, 2, 7],
	[76543, 7, 2],
];
export const files = new Map([
	[7, { repositoryId: 76543, complete: true, head: HEAD, base, paths: ["private-file"] }],
	[3, { repositoryId: 76543, complete: true, head: other, base, paths: ["private-file", "second"] }],
]);
export function fixture(rows: readonly unknown[] = issues, prs: readonly unknown[] = pulls) {
	const github = gitHubWith(rows, prs);
	const poll = pollRepository(github.gh, R);
	const work = { poll, observedAt: now, headContradicted: () => false, locks: { ofARun: new Map(), bad: new Map() } };
	const host = { repository: R, markAuthor: "limen-builder-octo[bot]", branchesToConfirm: new Set<number>() };
	const checkout = {
		defaultBranch: "main",
		remoteHeads: new Map([
			["main", base],
			["run/3", other],
			["run/7", HEAD],
		]),
	};
	const dependencies = { repositoryId: 76543, observedAt: now, complete: true, edges };
	const source: PictureSource = { work, host, checkout, base, current: 7, repositoryId: 76543, dependencies, files };
	return { source, calls: github.calls };
}

if (import.meta.main) {
	const { source, calls } = fixture();
	const nearby = nearbyWorkBlock(source.work, source.host, source.checkout, source.current, now).join("\n");
	const picture = projectPicture(
		() => source,
		() => now,
	);
	console.log(`${nearby}\n`);
	console.log(picture);
	console.log({
		nearbyBytes: Buffer.byteLength(nearby),
		pictureBytes: Buffer.byteLength(picture),
		reads: calls.length,
	});
}
