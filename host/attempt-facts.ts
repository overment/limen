import { createHash } from "node:crypto";
import { inputsNoRunHandled } from "../loop/start.ts";
import type { IssueView, RunMark, WorkOnAPullRequest } from "../loop/world.ts";
import { FULL_COMMIT } from "./build.ts";
import { REPOSITORY_NAME } from "./config.ts";
import type { TickState } from "./tick-state.ts";
import { isProjectSlug } from "./trace-projects.ts";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const triggers = new Set([
	"review",
	"checks-failed",
	"behind",
	"conflict",
	"run-died",
	"initial",
	"continue",
	"restart",
	"owner-answer",
	"change-request",
	"request",
	"comment",
	"other",
]);

type Cause = { readonly [K in keyof WorkOnAPullRequest]?: WorkOnAPullRequest[K] | undefined };

export function startReason(view: IssueView, mark: RunMark, work: Cause): string {
	if (work.review) {
		return "review";
	}
	if (work.fix) {
		return work.fix.blocker;
	}
	const earlier = view.runs.filter((run) => run.run !== mark.run);
	const last = earlier.at(-1);
	if (!last) {
		return "initial";
	}
	const input = inputsNoRunHandled({ ...view, runs: earlier }).toSorted((a, b) => b.at - a.at)[0];
	if (input?.kind === "answer") {
		return "owner-answer";
	}
	if (last.outcome === "died" || last.outcome === "stopped") {
		return "restart";
	}
	if (input) {
		return input.kind === "review" ? "change-request" : input.kind;
	}
	return last.outcome === "continue" ? "continue" : "other";
}

function projectFact(project: unknown, repository?: string): { project?: string } {
	const fallback =
		typeof project === "string" &&
		project.length <= 160 &&
		REPOSITORY_NAME.test(project) &&
		project === repository?.toLowerCase();
	return isProjectSlug(project) || fallback ? { project } : {};
}

export function startFacts(tick: TickState, mark: RunMark, work: Cause, prompt: string, initialHead: string) {
	const { read, host } = tick;
	const { title, body } = read.issue;
	const boundary = read.view.inputs.filter((item) => item.kind === "request" || item.kind === "answer");
	const latest = boundary.toSorted((a, b) => b.at - a.at)[0];
	return {
		...projectFact(host.traceProject ?? host.repository.toLowerCase(), host.repository),
		trigger: startReason(read.view, mark, work),
		issueDigest: digest(JSON.stringify([title, body])),
		fixedPromptDigest: digest(prompt),
		...(latest ? { requestDigest: digest(JSON.stringify([latest.id, latest.at])) } : {}),
		...(host.fullBuild?.startsWith(host.build) ? { release: host.fullBuild } : {}),
		initialHead,
		nodeVersion: process.version,
		workspaceReadyAt: host.now(),
	};
}

export type StartFacts = ReturnType<typeof startFacts>;

export function savedFacts(value: unknown, repository?: string): { startFacts?: StartFacts } {
	if (!value || typeof value !== "object") {
		return {};
	}
	const data: Record<string, unknown> = Object.fromEntries(Object.entries(value));
	const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
	const {
		trigger,
		issueDigest,
		fixedPromptDigest,
		requestDigest,
		release,
		initialHead,
		nodeVersion,
		workspaceReadyAt,
	} = data;
	if (
		typeof trigger !== "string" ||
		!triggers.has(trigger) ||
		!hash(issueDigest) ||
		!hash(fixedPromptDigest) ||
		typeof initialHead !== "string" ||
		!FULL_COMMIT.test(initialHead) ||
		typeof nodeVersion !== "string" ||
		!/^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(nodeVersion) ||
		typeof workspaceReadyAt !== "number" ||
		!Number.isSafeInteger(workspaceReadyAt) ||
		workspaceReadyAt <= 0
	) {
		return {};
	}
	return {
		startFacts: {
			...projectFact(data.project, repository),
			trigger,
			issueDigest,
			fixedPromptDigest,
			initialHead,
			nodeVersion,
			workspaceReadyAt,
			...(hash(requestDigest) ? { requestDigest } : {}),
			...(typeof release === "string" && FULL_COMMIT.test(release) ? { release } : {}),
		},
	};
}
