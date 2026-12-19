import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { askGitHub, isRecord, refusal } from "./api.ts";
import { type StoredApp, storeApp } from "./config.ts";
import type { SecretStore } from "./file-store.ts";
import { LOOPBACK } from "./loopback.ts";
import {
	APP_ROLES,
	type AppRole,
	appManifest,
	CALLBACK_PATH,
	type FlowPlace,
	formTargetOf,
	installLinkOf,
	settingsLinkOf,
} from "./manifest.ts";
import { messagePage, startPage, storedPage } from "./pages.ts";

const RANDOM_BYTES_OF_A_STATE = 32;

type StateCheck =
	| { readonly kind: "issued"; readonly role: AppRole }
	| { readonly kind: "unknown" }
	| { readonly kind: "used" };

type States = {
	issue(role: AppRole): string;
	take(state: string): StateCheck;
};

export function issuedStates(): States {
	const issued = new Map<string, { readonly role: AppRole; used: boolean }>();
	return {
		issue(role) {
			const state = randomBytes(RANDOM_BYTES_OF_A_STATE).toString("hex");
			issued.set(state, { role, used: false });
			return state;
		},
		take(state) {
			const found = issued.get(state);
			if (!found) {
				return { kind: "unknown" };
			}
			if (found.used) {
				return { kind: "used" };
			}
			found.used = true;
			return { kind: "issued", role: found.role };
		},
	};
}

type CreatedApp = { readonly id: number; readonly slug: string; readonly name: string; readonly pem: string };

const CREATED = 201;

async function convertCode(api: string, code: string): Promise<CreatedApp> {
	const what = "the conversion of the code";
	const answer = await askGitHub(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
		what,
		method: "POST",
	});
	if (answer.status !== CREATED) {
		throw refusal(what, answer);
	}
	const body = isRecord(answer.body) ? answer.body : {};
	const { id, slug, name, pem } = body;
	if (typeof id !== "number" || typeof slug !== "string" || typeof name !== "string" || typeof pem !== "string") {
		throw new Error("GitHub converted the code, but the answer lacks the id, the slug, the name or the key.");
	}
	return { id, slug, name, pem };
}

export type FlowHandlerContext = FlowPlace & {
	readonly port: () => number;
	readonly states: States;
	readonly store: SecretStore;
	readonly isStored: (role: AppRole) => boolean;
	readonly onStored: (app: StoredApp, installLink: string) => void;
	readonly onRefused: (reason: string) => void;
};

type PageAnswer = { readonly status: number; readonly html: string; readonly afterSent?: () => void };

function refusedStep(context: FlowHandlerContext, status: number, reason: string): PageAnswer {
	context.onRefused(reason);
	return { status, html: messagePage("Limen refused this step", reason) };
}

async function convertedOrReason(api: string, code: string): Promise<CreatedApp | string> {
	try {
		return await convertCode(api, code);
	} catch (error) {
		return error instanceof Error ? error.message : "The conversion failed.";
	}
}

function reasonIfItFails(action: () => void): string | undefined {
	try {
		action();
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : "It failed.";
	}
}

async function answerTheCallback(context: FlowHandlerContext, query: URLSearchParams): Promise<PageAnswer> {
	const checked = context.states.take(query.get("state") ?? "");
	if (checked.kind !== "issued") {
		const reason = `The state of this callback is ${checked.kind}: this flow did not issue it, or it was used.`;
		return refusedStep(context, 400, reason);
	}
	const code = query.get("code") ?? "";
	if (!code) {
		return refusedStep(context, 400, `The callback for the ${checked.role} App has no code.`);
	}
	const created = await convertedOrReason(context.api, code);
	if (typeof created === "string") {
		return refusedStep(context, 502, `The ${checked.role} App was not stored. ${created}`);
	}
	const { id, slug, name } = created;
	const notKept = reasonIfItFails(() => context.store.put(name, created.pem));
	if (notKept !== undefined) {
		const fix = `Make a new private key on ${settingsLinkOf(context, slug)} and store it by hand.`;
		return refusedStep(
			context,
			500,
			`GitHub created the App ${name} (id ${id}), but its key was not stored: ${notKept} ${fix}`,
		);
	}
	const app: StoredApp = { role: checked.role, id, slug, name };
	const notWritten = reasonIfItFails(() => storeApp(context.appsFile, app));
	if (notWritten !== undefined) {
		return refusedStep(
			context,
			500,
			`The key of ${name} (id ${id}) is in the store, but its id was not written: ${notWritten}`,
		);
	}
	const installLink = installLinkOf(context.github, slug);
	return {
		status: 200,
		html: storedPage({ name, id, installLink }),
		afterSent: () => context.onStored(app, installLink),
	};
}

const START_PATH = /^\/start\/([a-z]+)$/;
const isAppRole = (text: string): text is AppRole => APP_ROLES.some((role) => role === text);

function answerTheStart(context: FlowHandlerContext, role: AppRole): PageAnswer {
	if (context.isStored(role)) {
		return { status: 409, html: messagePage(`The ${role} App is already stored`, "Nothing more to do on this link.") };
	}
	const manifest = appManifest(role, { ...context, port: context.port() });
	return { status: 200, html: startPage(manifest, formTargetOf(context, context.states.issue(role))) };
}

async function pageFor(context: FlowHandlerContext, request: IncomingMessage): Promise<PageAnswer> {
	const url = new URL(request.url ?? "/", `http://${LOOPBACK}`);
	const startedRole = START_PATH.exec(url.pathname)?.[1] ?? "";
	if (request.method === "GET" && isAppRole(startedRole)) {
		return answerTheStart(context, startedRole);
	}
	if (request.method === "GET" && url.pathname === CALLBACK_PATH) {
		return await answerTheCallback(context, url.searchParams);
	}
	return {
		status: 404,
		html: messagePage("Not found", "This server knows /start/builder, /start/reviewer and /callback."),
	};
}

export async function handleFlowRequest(
	context: FlowHandlerContext,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	const page = await pageFor(context, request);
	response.writeHead(page.status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
	response.end(page.html, page.afterSent);
}
