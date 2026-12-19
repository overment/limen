import type { Exec } from "../host/exec.ts";
import { type Fields, fieldsOf, isAnApp, loginOf, readPages } from "./api-json.ts";
import { type CommentOnGitHub, permissionsLookedUpOnce, timeOf } from "./comments.ts";
import { renderDocument, withOrigin } from "./documents.ts";
import { hiddenDataIn, hiddenLine } from "./hidden-line.ts";
import { FAST_LABEL, REVIEW_LABEL, STOP_LABEL, sameName } from "./names.ts";
import type { Origin } from "./origin.ts";
import type { TemplateFiles } from "./templates.ts";
import { mayWrite } from "./triggers.ts";

type LabelAdded = {
	readonly at: number;
	readonly by: string | undefined;
	readonly throughAnApp: boolean;
	readonly actor: unknown;
};

const EVENT_OF_A_NEW_LABEL = "labeled";
const EVENTS_ON_ONE_PAGE = 100;

const addsTheLabel = (event: Fields, label: string) =>
	event.event === EVENT_OF_A_NEW_LABEL &&
	typeof event.label === "object" &&
	event.label !== null &&
	"name" in event.label &&
	typeof event.label.name === "string" &&
	sameName(event.label.name, label);

const ACTOR = "the actor of an event";
const hasAnActor = (event: Fields) => typeof event.actor === "object" && event.actor !== null;
const actorOf = (event: Fields) => (hasAnActor(event) ? loginOf(event.actor, ACTOR) : undefined);
const cameThroughAnApp = (event: Fields) =>
	(hasAnActor(event) && isAnApp(event.actor, ACTOR)) ||
	(event.performed_via_github_app !== null && event.performed_via_github_app !== undefined);

function timesTheLabelWasAdded(gh: Exec, repository: string, issue: number, label: string): LabelAdded[] {
	const path = `repos/${repository}/issues/${issue}/events?per_page=${EVENTS_ON_ONE_PAGE}`;
	return readPages(gh, path, `the event read of #${issue}`)
		.map((event) => fieldsOf(event, "an event"))
		.filter((event) => addsTheLabel(event, label))
		.map((event) => ({
			at: timeOf(event, "an event"),
			by: actorOf(event),
			throughAnApp: cameThroughAnApp(event),
			actor: event.actor,
		}));
}

export function reviewRequestAfter(gh: Exec, repository: string, issue: number, after: number, pin?: number) {
	const events = timesTheLabelWasAdded(gh, repository, issue, REVIEW_LABEL);
	const newest = events.toSorted((a, b) => b.at - a.at)[0];
	if (!newest?.by || newest.throughAnApp || !(newest.at > after)) {
		return undefined;
	}
	if (pin && fieldsOf(newest.actor, ACTOR).id !== pin) {
		return undefined;
	}
	if (events.some((event) => event !== newest && !(event.at < newest.at))) {
		return undefined;
	}
	return mayWrite(permissionsLookedUpOnce(gh, repository)(newest.by)) ? { at: newest.at, by: newest.by } : undefined;
}

export type FastLabel =
	| { readonly counts: true; readonly by: string; readonly at: number }
	| { readonly counts: false; readonly why: string };

export function fastLabelOf(gh: Exec, repository: string, issue: number): FastLabel {
	const newest = timesTheLabelWasAdded(gh, repository, issue, FAST_LABEL)
		.sort((a, b) => a.at - b.at)
		.at(-1);
	if (!newest) {
		return { counts: false, why: "GitHub holds no event that added it" };
	}
	const { by, at, throughAnApp } = newest;
	if (by === undefined) {
		return { counts: false, why: "GitHub does not name who added it" };
	}
	if (throughAnApp) {
		return { counts: false, why: `${by} added it as an App or through an App, and only a person may` };
	}
	if (!mayWrite(permissionsLookedUpOnce(gh, repository)(by))) {
		return { counts: false, why: `${by} added it and has no write access` };
	}
	return { counts: true, by, at };
}

export type StopLabel = { readonly by: string | undefined; readonly at: number | undefined; readonly said: boolean };
type StopSaid = { readonly by: string; readonly at: string; readonly run: string | undefined };

const KIND_OF_THE_STOP_LINE = "stop";

const saysAStop = (comment: CommentOnGitHub, writer: string) =>
	sameName(comment.login, writer) && hiddenDataIn(KIND_OF_THE_STOP_LINE, comment.body) !== undefined;

export function readStopLabel(
	gh: Exec,
	repository: string,
	issue: number,
	comments: readonly CommentOnGitHub[],
	writer: string,
): StopLabel {
	const newest = timesTheLabelWasAdded(gh, repository, issue, STOP_LABEL)
		.sort((a, b) => a.at - b.at)
		.at(-1);
	const since = newest?.at ?? Number.NEGATIVE_INFINITY;
	const said = comments.some((comment) => comment.at >= since && saysAStop(comment, writer));
	return { by: newest?.by, at: newest?.at, said };
}

export function stopComment(files: TemplateFiles, stop: StopSaid, origin: Origin, parts: readonly string[] = []) {
	const { by, at, run } = stop;
	const document = run === undefined ? "stop-label.no-run" : "stop-label.run";
	const facts = { "stop.by": by, "stop.at": at, ...(run === undefined ? {} : { "run.name": run }) };
	const body = renderDocument(files, document, { facts });
	return withOrigin([body, hiddenLine(KIND_OF_THE_STOP_LINE, run === undefined ? {} : { run }), ...parts], origin);
}
