import { handledInput } from "./budget.ts";
import { stepOfTheGate, waitsForALanding } from "./landing.ts";
import type { FailedChecks, IssueView, PullRequestView, QuestionToTheOwner, RunMark } from "./world.ts";

const NO_CHECK_IS_NAMED: FailedChecks = { checks: [], othersRun: false };

function repairThatLeftTheHeadAsItWas(issue: IssueView, pullRequest: PullRequestView): RunMark | undefined {
	const repairs = issue.runs.filter(
		(mark) => handledInput(mark) && !mark.publicationFailed && mark.checksRepair?.head === pullRequest.head,
	);
	const tried = new Set(repairs.flatMap((mark) => mark.checksRepair?.checks ?? []));
	const { checks } = pullRequest.failedChecks ?? NO_CHECK_IS_NAMED;
	const theSameChecksStillFail = checks.every((check) => check.outsideTheCode || tried.has(check.key));
	return theSameChecksStillFail ? repairs.at(-1) : undefined;
}

type StepWithNoBuilder = "wait" | QuestionToTheOwner;

export function stepThatStartsNoBuilder(issue: IssueView, pullRequest: PullRequestView): StepWithNoBuilder | undefined {
	if (!waitsForALanding(issue)) {
		return undefined;
	}
	const { number, head } = pullRequest;
	const { checks, othersRun } = pullRequest.failedChecks ?? NO_CHECK_IS_NAMED;
	const step = stepOfTheGate(pullRequest, false);
	if (step === "failed-outside-the-code") {
		const reason = `each failed check of the pull request #${number} never started, was cancelled or timed out, so no builder run starts for it`;
		return { reason, failedChecks: { pullRequest: number, head, why: "outside-the-code", checks } };
	}
	const repair = step === "checks-failed" ? repairThatLeftTheHeadAsItWas(issue, pullRequest) : undefined;
	if (!repair) {
		return undefined;
	}
	const reason = `the builder run ${repair.run} left no new commit for the failed checks of the pull request #${number}, and they still fail, so no second one starts for that commit`;
	return othersRun
		? "wait"
		: { reason, failedChecks: { pullRequest: number, head, why: "repaired-with-no-new-commit", checks } };
}
