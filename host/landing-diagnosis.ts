import { hash } from "node:crypto";
import { originByTheWriter } from "../github/comments.ts";
import {
	commitNamed,
	oneLine,
	pullRequestNamed,
	renderDocument,
	textAboveTheOrigin,
	withOrigin,
} from "../github/documents.ts";
import { hiddenLine, withoutHiddenLines } from "../github/hidden-line.ts";
import { inertAfterALabel } from "../github/inert-text.ts";
import { ORIGIN_RUN_OF_THE_LOOP } from "../github/origin.ts";
import type { IssueRead } from "../github/read.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import type { FailedCheck } from "../loop/world.ts";
import { secretsOfTheMachine } from "./engine.ts";
import { type ActionOf, type Host, loopOrigin, modelLabel, type TickState } from "./tick-state.ts";

const marker = (pullRequest: number, head: string) => hiddenLine("landing", { pullRequest, head });
const name = "Landing batch";
const key = hash("sha256", name).slice(0, 12);

export function diagnosisFor(tick: TickState, { pullRequest, head }: ActionOf<"merge">, diagnosis: string) {
	const { repository, templates, engine } = tick.host;
	const facts = {
		"pull-request.link": pullRequestNamed(repository, pullRequest),
		"run.commit": commitNamed(repository, head),
	};
	const summary = inertAfterALabel(oneLine(withoutSecrets(diagnosis, secretsOfTheMachine(engine.environment))));
	const body = renderDocument(templates, "landing-diagnosis", { facts, summary });
	return withOrigin([marker(pullRequest, head), body], {
		...loopOrigin(tick),
		role: "builder",
		model: modelLabel(engine),
	});
}

export function landingFailure(host: Host, read: IssueRead, head: string): FailedCheck | undefined {
	const landing = read.view.landing;
	const pull = landing?.pullRequest;
	if (
		host.targetBranch ||
		host.taskOwnerId ||
		landing?.rule.merge === "owner" ||
		!pull ||
		pull.head !== head ||
		pull.merged
	) {
		return;
	}
	const line = marker(pull.number, head);
	const comment = read.comments.find(
		(entry) =>
			entry.body.split(/\r?\n/, 1)[0] === line &&
			originByTheWriter(entry, host.markAuthor)?.run === ORIGIN_RUN_OF_THE_LOOP,
	);
	if (!comment) {
		return;
	}
	const link = `https://github.com/${host.repository}/issues/${read.issue.number}#issuecomment-${comment.id}`;
	const words = [oneLine(withoutHiddenLines(textAboveTheOrigin(comment.body))).slice(0, 1000)];
	return { key, name, link, words, conclusion: "excluded", outsideTheCode: false };
}

export function withLandingFailure(host: Host, read: IssueRead): IssueRead {
	const { view } = read;
	const landing = view.landing;
	const pull = landing?.pullRequest;
	if (!pull || !landing || pull.mergeState !== "clean") {
		return read;
	}
	const failed = landingFailure(host, read, pull.head);
	if (!failed) {
		return read;
	}
	const failedChecks = {
		checks: [failed, ...(pull.failedChecks?.checks ?? [])],
		othersRun: pull.requiredChecks === "pending",
	};
	const pullRequest = { ...pull, mergeState: "checks-failed" as const, failedChecks };
	return { ...read, view: { ...view, landing: { ...landing, pullRequest } } };
}
