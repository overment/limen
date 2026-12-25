import { withoutSecrets } from "../github/without-secrets.ts";
import type { StartFacts } from "./attempt-facts.ts";
import type { Attempt } from "./attempt-trace.ts";
import { BUILD_THAT_GIT_DOES_NOT_NAME, FULL_COMMIT } from "./build.ts";
import { REPOSITORY_NAME } from "./config.ts";
import { NAME_IN_A_LABEL } from "./config-fields.ts";
import { activityFields } from "./pi-activity.ts";
import type { PiUsage } from "./pi-usage.ts";

export type Measurement = {
	readonly start: (StartFacts & { readonly project?: string }) | undefined;
	readonly publisher: string;
	readonly workerOutcome: string;
	readonly ownerHold: boolean;
	readonly base: string | undefined;
	readonly candidate: string | undefined;
	readonly reviewedHead: string | undefined;
	readonly branch: string | undefined;
	readonly pullRequest: number | undefined;
	readonly sandbox: string | undefined;
	readonly engineProfile?: string | undefined;
};

const verified = (value: string | undefined) =>
	typeof value === "string" && FULL_COMMIT.test(value) ? value : undefined;
const label = (value: string | undefined, limit = 100) =>
	typeof value === "string" && value.length <= limit && NAME_IN_A_LABEL.test(value) ? value : undefined;

function identityOf(run: Attempt, secrets: readonly string[]) {
	const safe = (value: string | undefined) => (value && withoutSecrets(value, secrets) === value ? value : undefined);
	const name = run.repository;
	const repository =
		typeof name === "string" && name.length <= 160 && REPOSITORY_NAME.test(name) && !name.startsWith(".")
			? safe(name)
			: undefined;
	const slug = run.measurement?.start?.project;
	const project =
		typeof slug === "string" && slug.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? safe(slug) : undefined;
	return {
		host: safe(label(run.machine)),
		project: project ?? safe(repository?.toLowerCase()),
		repository,
		issue: String(run.issue),
		role: run.role,
		attempt: String(run.attempt),
		run: safe(label(run.run, 160)),
		build: run.build === BUILD_THAT_GIT_DOES_NOT_NAME ? undefined : safe(label(run.build, 64)),
	};
}

function contextOf(run: Attempt, facts: Measurement, repository: string | undefined) {
	const { start, pullRequest } = facts;
	const effort = run.model?.match(/^\S+\/\S+ ([a-z0-9_-]{1,32})$/)?.[1];
	const release = verified(start?.release);
	const pr = pullRequest && Number.isSafeInteger(pullRequest) && pullRequest > 0 ? pullRequest : undefined;
	return {
		trigger: label(start?.trigger),
		issueDigest: start?.issueDigest,
		fixedPromptDigest: start?.fixedPromptDigest,
		requestDigest: start?.requestDigest,
		initialHead: start?.initialHead,
		nodeVersion: start?.nodeVersion,
		workspaceReadyAt: start?.workspaceReadyAt,
		release: run.build && release?.startsWith(run.build) ? release : undefined,
		publisher: label(facts.publisher),
		workerOutcome: label(facts.workerOutcome),
		ownerHold: facts.ownerHold,
		sandbox: label(facts.sandbox),
		engineProfile: label(facts.engineProfile),
		effort,
		base: verified(facts.base),
		candidate: verified(facts.candidate),
		branch: facts.branch === `run/${run.issue}` ? facts.branch : undefined,
		reviewedHead: verified(facts.reviewedHead),
		pullRequest: pr,
		issueUrl: repository && `https://github.com/${repository}/issues/${run.issue}`,
		pullRequestUrl: pr && repository ? `https://github.com/${repository}/pull/${pr}` : undefined,
	};
}

function scanState(usage: PiUsage) {
	if (usage.scanPartial) {
		return "partial";
	}
	return usage.modelCalls === undefined ? "unknown" : "observed";
}

function coverage(expected: number | undefined, recorded: number) {
	if (expected === undefined) {
		return "unknown";
	}
	if (expected === 0) {
		return "none";
	}
	return expected === recorded ? "complete" : "partial";
}

const hashes = new Set([
	"initialHead",
	"base",
	"candidate",
	"reviewedHead",
	"release",
	"issueDigest",
	"fixedPromptDigest",
	"requestDigest",
]);

function field(name: string, value: string, secrets: readonly string[]) {
	if (
		hashes.has(name) &&
		/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) &&
		!secrets.some((s) => s.length >= 8 && value.includes(s))
	) {
		return value;
	}
	return withoutSecrets(value, secrets).slice(0, 320);
}

function piSession(usage: PiUsage, secrets: readonly string[]) {
	const ref = usage.piSessionRef;
	if (usage.piSessionAmbiguous) {
		return { piSessionState: "ambiguous" };
	}
	if (ref && /^[a-f0-9]{32}$/.test(ref) && withoutSecrets(ref, secrets) === ref) {
		return { piSessionState: "known", piSessionRef: ref };
	}
	return { piSessionState: "unknown" };
}

function captureOf(run: Attempt, usage: PiUsage, generations: number, tools: number) {
	const prices = generations ? (usage.responses?.filter((r) => r.estimate).length ?? 0) : 0;
	return {
		schema: 2,
		...activityFields(usage, run.started, run.endedAt),
		generationsSent: generations,
		toolsSent: tools,
		estimatesSent: prices,
		generationCoverage: coverage(usage.modelCalls, generations),
		toolCoverage: coverage(usage.toolCalls, tools),
		priceCoverage: coverage(usage.modelCalls, prices),
		scan: scanState(usage),
		contentClipped: usage.clipped === true || (run.summary?.length ?? 0) > 16000 || (run.issueTitle?.length ?? 0) > 256,
	};
}

export function traceDimensions(
	run: Attempt,
	usage: PiUsage,
	generations: number,
	tools: number,
	secrets: readonly string[],
) {
	const identity = identityOf(run, secrets);
	const { host, project, repository, role } = identity;
	const context = run.measurement && contextOf(run, run.measurement, repository);
	const dimensions = context ? { ...identity, ...context, ...captureOf(run, usage, generations, tools) } : identity;
	const metadata = (scope: "trace" | "observation", fields: Readonly<Record<string, unknown>>) =>
		Object.entries(fields).flatMap(([name, value]) =>
			value === undefined
				? []
				: [{ key: `langfuse.${scope}.metadata.${name}`, value: { stringValue: field(name, String(value), secrets) } }],
		);
	const raw = context ? [repository, host, role, context.trigger, context.effort, label(run.outcome)] : [];
	const tags = [
		host && `device:${host}`,
		project && `project:${project}`,
		repository && `repo:${repository.toLowerCase()}`,
		`role:${role}`,
	];
	const tagArray = (items: (string | undefined)[]) => ({
		key: "langfuse.trace.tags",
		value: {
			arrayValue: { values: items.flatMap((item) => (item ? [{ stringValue: withoutSecrets(item, secrets) }] : [])) },
		},
	});
	const common = metadata("observation", identity);
	if (context?.release && field("release", context.release, secrets) === context.release) {
		common.push({ key: "langfuse.release", value: { stringValue: context.release } });
	}
	return {
		identity,
		agent: [
			...metadata("trace", { ...dimensions, ...piSession(usage, secrets) }),
			...common,
			tagArray([...raw, ...tags]),
		],
		child: [...common, tagArray(tags)],
	};
}
