import { ROLE_THAT_CHANGES_THE_GUIDES } from "../extension/roles.ts";
import { fieldsOf, numberIn, parseJson } from "../github/api-json.ts";
import { withOrigin } from "../github/documents.ts";
import { ensureLabels, openIssue } from "../github/gh.ts";
import { answeredLine, readGuideTasks, topicLine } from "../github/guide-tasks.ts";
import { engineLabel, KNOWLEDGE_MAINTENANCE_LABEL, placeLabel, roleLabel, sameName } from "../github/names.ts";
import { ORIGIN_RUN_OF_THE_LOOP } from "../github/origin.ts";
import { stillHoldsTheUpkeepLease, takeTheUpkeepLease } from "../github/upkeep-lease.ts";
import type { EngineChoice } from "./engine.ts";
import { succeeded } from "./exec.ts";
import { engineInTheOrigin, type Host, modelLabel } from "./tick-state.ts";
import type { UpkeepDraft } from "./upkeep-topics.ts";

const engineOfTheMaintainer = ({ engine, engines = [] }: Host): EngineChoice =>
	engines.find(({ profile }) => profile !== undefined && sameName(profile, ROLE_THAT_CHANGES_THE_GUIDES)) ?? engine;

function bodyOf(host: Host, engine: EngineChoice, { body, topic, readAt, runs }: UpkeepDraft): string {
	const { repository, machine, sandbox } = host;
	const lines = [answeredLine(repository, { readAt, runs }), topicLine(repository, topic)];
	return withOrigin([body, ...lines], {
		run: ORIGIN_RUN_OF_THE_LOOP,
		machine,
		sandbox: sandbox.name,
		role: ROLE_THAT_CHANGES_THE_GUIDES,
		model: engineInTheOrigin(modelLabel(engine), engine.profile),
	});
}

export function openOneUpkeepIssue(host: Host, drafts: readonly UpkeepDraft[], place: string): string {
	const { gh, repository, machine, locks, limits } = host;
	if (drafts.length === 0) {
		return "upkeep: no topic needs a new issue";
	}
	const lease = takeTheUpkeepLease(locks, { machine, expiresAt: host.now() + limits.leaseMs }, host.now());
	if (typeof lease === "string") {
		return `upkeep: opened no issue, because ${lease}`;
	}
	const tasks = readGuideTasks(gh, repository, host.markAuthor);
	const open = tasks.find((task) => task.open);
	if (open) {
		return `upkeep: opened no issue, because #${open.number} is still open`;
	}
	const answeredRuns = tasks.flatMap(({ answered }) => answered?.runs ?? []);
	const draft = drafts.find(({ runs }) => !runs.some((run) => answeredRuns.includes(run)));
	if (!draft) {
		return "upkeep: each topic already has its issue";
	}
	const engine = engineOfTheMaintainer(host);
	const ofTheProfile = engine.profile === undefined ? [] : [engineLabel(engine.profile)];
	const ofTheRole = [roleLabel(ROLE_THAT_CHANGES_THE_GUIDES), KNOWLEDGE_MAINTENANCE_LABEL];
	const labels = [placeLabel(place), ...ofTheRole, ...ofTheProfile];
	ensureLabels(gh, repository, labels);
	const issue = { title: draft.title, body: bodyOf(host, engine, draft), labels };
	if (!stillHoldsTheUpkeepLease(locks, lease, host.now())) {
		return "upkeep: opened no issue, because this machine lost its lease";
	}
	const opened = succeeded(openIssue(gh, repository, issue), "the new upkeep issue");
	const what = "the new upkeep issue";
	return `upkeep: opened #${numberIn(fieldsOf(parseJson(opened, what), what), "number", what)} for ${draft.topic}, with ${draft.runs.length} report(s)`;
}
