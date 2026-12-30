import type { Role } from "../extension/roles.ts";
import type { MarkLine } from "../github/run-mark.ts";
import type { OverALimit } from "./run-time.ts";

export const REVIEW_RULES = ["label", "always", "never"] as const;
export const MERGE_RULES = ["owner", "approved", "ready"] as const;
export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;

export type RepositoryRule = {
	readonly review: (typeof REVIEW_RULES)[number];
	readonly merge: (typeof MERGE_RULES)[number];
	readonly method: (typeof MERGE_METHODS)[number];
};
export type MergeMethod = RepositoryRule["method"];
export type FastTrackOfAMerge = { readonly source: "label" | "run"; readonly by: string };
type MergeOfAHead = {
	readonly head: string;
	readonly method: MergeMethod;
	readonly fastTrack?: FastTrackOfAMerge;
};
export type ReviewOnHead = "approved" | "changes-requested";
export type ChecksVerdict = "failed" | "passed" | "pending";
export type MergeState = "clean" | "unknown" | "conflict" | "checks-failed" | "behind" | "waits" | "held";

export type FailedCheck = {
	readonly key: string;
	readonly name: string;
	readonly conclusion: string;
	readonly link: string;
	readonly checkRun?: number;
	readonly outsideTheCode: boolean;
	readonly words: readonly string[];
	readonly whyNoWords?: string;
};
export type FailedChecks = { readonly checks: readonly FailedCheck[]; readonly othersRun: boolean };
export type QuestionAboutChecks = {
	readonly pullRequest: number;
	readonly head: string;
	readonly why: "outside-the-code" | "repaired-with-no-new-commit";
	readonly checks: readonly FailedCheck[];
};

export type Blocker = "conflict" | "behind" | "checks-failed" | "run-died";
export type Reconsideration = {
	readonly head: string;
	readonly review: number;
	readonly check: number;
	readonly request: { readonly at: number; readonly by: string };
	readonly evidence: string;
};
export type ReviewOfAPullRequest = { readonly pullRequest: number; readonly reconsider?: Reconsideration };
export type FixOfAPullRequest = { readonly pullRequest: number; readonly blocker: Blocker };
export type MergeByHand = { readonly pullRequest: number; readonly paths: readonly string[] };
export type QuestionBudget = {
	readonly kind: "total-runs" | "change-requests" | "reviewer-verdicts";
	readonly count: number;
	readonly limit: number;
};
export type Prerequisite = {
	readonly name: string;
	readonly state:
		| "open"
		| "not-landed"
		| "landed"
		| "no-change"
		| "unknown"
		| "not-planned"
		| "never-landed"
		| "unreadable"
		| "loop";
	readonly says: string;
	readonly fault?: string;
	readonly allowedBy?: string;
};
export type QuestionToTheOwner = {
	readonly reason: string;
	readonly prerequisites?: readonly Prerequisite[];
	readonly budget?: QuestionBudget;
	readonly changesRequestedOnHead?: true;
	readonly fastTrackHold?: "no-check" | "held";
	readonly mergeByHand?: MergeByHand;
	readonly budgetRun?: string;
	readonly conflictingEngines?: readonly string[];
	readonly failedChecks?: QuestionAboutChecks;
};
export type WorkOnAPullRequest = { readonly review?: ReviewOfAPullRequest; readonly fix?: FixOfAPullRequest };

export type FastTrackOfALabel = { readonly source: "label"; readonly by: string; readonly at: number };
export type FastTrackOfARun = { readonly source: "run"; readonly by: string };
export type FastTrack = FastTrackOfALabel | FastTrackOfARun;
export type ChecksOfAFastTrack = ChecksVerdict | "no-check";

export type PullRequestView = {
	readonly number: number;
	readonly head: string;
	readonly reviewLabel: boolean;
	readonly approvedOnHead: boolean;
	readonly carriedApproval?: { readonly base: string; readonly commit: string; readonly byReviewer: boolean };
	readonly reviewOnHead: ReviewOnHead | undefined;
	readonly reconsider?: Reconsideration;
	readonly changesTheRule: boolean;
	readonly changedPaths: readonly string[];
	readonly pathsAtBase?: ReadonlyMap<string, string> | undefined;
	readonly merged: boolean;
	readonly mergeState: MergeState | undefined;
	readonly requiredChecks: ChecksVerdict | undefined;
	readonly headSeenAt?: number;
	readonly fastTrack?: FastTrackOfALabel;
	readonly checksOfTheHead?: ChecksOfAFastTrack;
	readonly failedChecks?: FailedChecks | undefined;
};

export type Landing = {
	readonly rule: RepositoryRule;
	readonly projectText: readonly string[];
	readonly pullRequest: PullRequestView | undefined;
	readonly reviewerRuns: boolean;
	readonly workflows?: boolean;
};

export type InputKind = "request" | "comment" | "review" | "answer";
export type Input = {
	readonly id: string;
	readonly kind: InputKind;
	readonly at: number;
	readonly byTheReviewer?: boolean;
	readonly asksForARun?: true;
};
export type RunMark = MarkLine & { readonly attempt: number };

export type IssueView = {
	readonly number: number;
	readonly open: boolean;
	readonly place: string | undefined;
	readonly role: Role;
	readonly engines?: readonly string[];
	readonly needsOwner: boolean;
	readonly stop?: { readonly said: boolean };
	readonly askedToMergeByHand?: MergeByHand;
	readonly inputs: readonly Input[];
	readonly missesACountedComment?: true;
	readonly runs: readonly RunMark[];
	readonly landing?: Landing;
	readonly prerequisites?: readonly Prerequisite[];
};

export type LocalRun = {
	readonly issue: number;
	readonly run: string;
	readonly processAlive: boolean;
	readonly hasResult: boolean;
	readonly branchMoved: boolean;
	readonly startedAt: number;
	readonly lastOutputAt: number;
};

export type MachineView = {
	readonly machine: string;
	readonly places: readonly string[];
	readonly engines?: readonly string[];
	readonly mostRunsAtOneTime: number;
	readonly localRuns: readonly LocalRun[];
	readonly pausedForAnOutage?: boolean;
	readonly drains?: boolean;
};

export type Limits = {
	readonly leaseMs: number;
	readonly renewMs: number;
	readonly stallMs: number;
	readonly mostRunMs: number;
	readonly retryBackoffMs: readonly number[];
	readonly outageBackoffMs: readonly number[];
	readonly mostRunsForOneIssue: number;
	readonly mostReviewRounds: number;
};

export const OUTCOME_OF_A_DEAD_RUN = "died";
export const OUTCOME_OF_A_STOPPED_RUN = "stopped";
export const OUTCOMES_THAT_THE_LOOP_WRITES: readonly string[] = [OUTCOME_OF_A_DEAD_RUN, OUTCOME_OF_A_STOPPED_RUN];
type OutcomeThatTheLoopWrites = typeof OUTCOME_OF_A_DEAD_RUN | typeof OUTCOME_OF_A_STOPPED_RUN;

type ClaimAndStart = WorkOnAPullRequest & {
	readonly kind: "claim-and-start";
	readonly issue: number;
	readonly attempt: number;
};

type OnRun = { readonly issue: number; readonly run: string };
type OnPullRequest = { readonly issue: number; readonly pullRequest: number };
type KindOnARun = "publish" | "push" | "renew" | "stop-local" | "clean-local";
type KindOnAnIssue = "owner-answered" | "say-stop";
export type Action =
	| ClaimAndStart
	| (OnRun & { readonly kind: "end-run"; readonly outcome: OutcomeThatTheLoopWrites; readonly overLimit?: OverALimit })
	| { [K in KindOnARun]: OnRun & { readonly kind: K } }[KindOnARun]
	| ({ readonly kind: "ask-owner"; readonly issue: number } & QuestionToTheOwner)
	| (OnPullRequest & MergeOfAHead & { readonly kind: "merge" })
	| (OnPullRequest & { readonly kind: "update-branch"; readonly head: string })
	| (OnPullRequest & { readonly kind: "close-landed" })
	| { [K in KindOnAnIssue]: { readonly kind: K; readonly issue: number } }[KindOnAnIssue];

export const currentRunOf = (issue: IssueView) => issue.runs.find((mark) => mark.state !== "ended");

export function currentRunHeldHere(issue: IssueView, local: LocalRun, machine: string): RunMark | undefined {
	const current = currentRunOf(issue);
	return current?.run === local.run && current.machine === machine ? current : undefined;
}
