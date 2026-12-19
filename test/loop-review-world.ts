import type { ReviewOnHead } from "../loop/world.ts";
import { addInput, note, type World, type WorldIssue } from "./loop-world.ts";

export type Verdict = "approve" | "request-changes";
export type WorldReview = {
	readonly plan: readonly Verdict[];
	readonly label: boolean;
	readonly reviewerRuns: boolean;
	readonly dies: boolean;
	readonly redHeads: number;
	readonly redChecksPassAfterTheQuestion: boolean;
	readonly aPersonMarksEachIssueFast: boolean;
	readonly noCheckRunsOnAHead: boolean;
	readonly gitHubHoldsEachPullRequest: boolean;
	readonly headAtStart: Map<string, string>;
	readonly given: Map<number, number>;
	readonly reviewsOffTheirHead: string[];
};

export const reviewPlan = (plan: readonly Verdict[], choices: Partial<WorldReview> = {}): WorldReview => ({
	plan,
	label: true,
	reviewerRuns: true,
	dies: false,
	redHeads: 0,
	redChecksPassAfterTheQuestion: false,
	aPersonMarksEachIssueFast: false,
	noCheckRunsOnAHead: false,
	gitHubHoldsEachPullRequest: false,
	headAtStart: new Map(),
	given: new Map(),
	reviewsOffTheirHead: [],
	...choices,
});

export function startAReview(world: World, issue: WorldIssue, run: string): boolean {
	const head = issue.pull?.head ?? "";
	world.review?.headAtStart.set(run, head);
	note(world, `${run} reviews #${issue.pull?.number} at ${head}`);
	return world.review?.dies !== true;
}

export function nextVerdict(world: World, issue: WorldIssue): Verdict {
	const plan = world.review?.plan ?? ["approve"];
	const given = world.review?.given.get(issue.number) ?? 0;
	return plan[Math.min(given, plan.length - 1)] ?? "approve";
}

const VERDICT_ON_THE_HEAD: Readonly<Record<Verdict, ReviewOnHead>> = {
	approve: "approved",
	"request-changes": "changes-requested",
};

export function applyTheReview(world: World, issue: WorldIssue, run: string, verdict: Verdict): void {
	const { pull, number } = issue;
	const review = world.review;
	const head = review?.headAtStart.get(run);
	if (!pull || !review || head === undefined) {
		review?.reviewsOffTheirHead.push(`${run} has no head that it started on`);
		return;
	}
	review.given.set(number, (review.given.get(number) ?? 0) + 1);
	pull.reviewsByTheReviewer[head] = VERDICT_ON_THE_HEAD[verdict];
	note(world, `${run} reviewed #${pull.number} at ${head}: ${verdict}`);
	if (verdict === "approve") {
		pull.approvedOn = head;
		pull.changesRequested = false;
		pull.approvedHeads.push(head);
		return;
	}
	pull.changesRequested = true;
	addInput(world, issue, "review", true);
}
