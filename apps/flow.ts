import { createServer } from "node:http";
import { GITHUB_API } from "./api.ts";
import { readStoredApps, type StoredApp } from "./config.ts";
import type { SecretStore } from "./file-store.ts";
import { closeNow, LOOPBACK, listenOnLoopback } from "./loopback.ts";
import { APP_ROLES, type AppRole, type FlowPlace, GITHUB } from "./manifest.ts";
import { type FlowHandlerContext, handleFlowRequest, issuedStates } from "./server.ts";

const MILLISECONDS_IN_A_SECOND = 1000;
export const DEFAULT_TIME_LIMIT_MS = 45 * 60 * MILLISECONDS_IN_A_SECOND;

export type FlowOptions = Partial<FlowPlace> & {
	readonly owner: string;
	readonly appsFile: string;
	readonly store: SecretStore;
	readonly port?: number;
	readonly timeLimitMs?: number;
	readonly onStored?: (app: StoredApp, installLink: string) => void;
	readonly onRefused?: (reason: string) => void;
};

type RunningFlow = {
	readonly port: number;
	readonly links: Readonly<Record<AppRole, string>>;
	readonly waiting: readonly AppRole[];
	readonly finished: Promise<readonly StoredApp[]>;
};

function placeOf(options: FlowOptions): FlowPlace {
	return {
		owner: options.owner,
		github: options.github ?? GITHUB,
		api: options.api ?? GITHUB_API,
		appsFile: options.appsFile,
		...(options.organization === undefined ? {} : { organization: options.organization }),
	};
}

export async function startAppFlow(options: FlowOptions): Promise<RunningFlow> {
	const place = placeOf(options);
	const stored = new Map(Object.values(readStoredApps(place.appsFile)).map((app) => [app.role, app]));
	const waiting = APP_ROLES.filter((role) => !stored.has(role));
	const allStored = () => APP_ROLES.every((role) => stored.has(role));
	let settle: (failure: Error | undefined) => void = () => undefined;
	const settled = new Promise<Error | undefined>((resolve) => {
		settle = resolve;
	});
	let port = 0;
	const context: FlowHandlerContext = {
		...place,
		port: () => port,
		states: issuedStates(),
		store: options.store,
		isStored: (role) => stored.has(role),
		onStored: (app, installLink) => {
			stored.set(app.role, app);
			options.onStored?.(app, installLink);
			if (allStored()) {
				settle(undefined);
			}
		},
		onRefused: (reason) => options.onRefused?.(reason),
	};
	const server = createServer((request, response) => {
		handleFlowRequest(context, request, response).catch((error: unknown) => {
			context.onRefused(error instanceof Error ? error.message : "The request failed.");
			response.destroy();
		});
	});
	port = await listenOnLoopback(server, options.port ?? 0);
	const limitMs = options.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS;
	const timer = setTimeout(() => {
		const missing = APP_ROLES.filter((role) => !stored.has(role)).join(" and the ");
		const seconds = limitMs / MILLISECONDS_IN_A_SECOND;
		settle(
			new Error(`The time limit of ${seconds} s ended before the ${missing} App was stored. The server is closed.`),
		);
	}, limitMs);
	if (allStored()) {
		settle(undefined);
	}
	const finished = settled.then(async (failure) => {
		clearTimeout(timer);
		await closeNow(server);
		if (failure) {
			throw failure;
		}
		return APP_ROLES.flatMap((role) => stored.get(role) ?? []);
	});
	const linkOf = (role: AppRole) => `http://${LOOPBACK}:${port}/start/${role}`;
	return { port, links: { builder: linkOf("builder"), reviewer: linkOf("reviewer") }, waiting, finished };
}
