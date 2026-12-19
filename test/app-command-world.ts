import { storeApp } from "../apps/config.ts";
import type { Call, Exec } from "../host/exec.ts";
import { execOf } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import type { Limits } from "../loop/world.ts";
import type { FakeGitHub as FakeAppsApi } from "./apps-fake-github.ts";
import { memoryStore, testKey } from "./apps-fakes.ts";
import { commandWorld } from "./command-world.ts";
import type { FakeUser } from "./fake-gh.ts";
import { pause } from "./session.ts";

export const BUILDER = { id: 5101, slug: "limen-builder-octo", login: "limen-builder-octo[bot]", user: 3591 };
export const REVIEWER = {
	id: 5202,
	slug: "limen-reviewer-octo",
	login: "limen-reviewer-octo[bot]",
	user: 3592,
};
export const BUILDER_EMAIL = `${BUILDER.user}+${BUILDER.login}@users.noreply.github.com`;
const HOUR_MS = 60 * 60 * 1000;
const INSTALLATION = 31;

type AppWorldChoices = {
	readonly reviewer?: boolean;
	readonly reviewerKey?: boolean;
	readonly installedOn?: string;
	readonly behavior?: string;
	readonly labels?: string[];
	readonly clockStepMs?: number;
	readonly limits?: Limits;
};
type Issued = { readonly token: string; readonly appId: number; readonly expiresAt: number };
type Used = { readonly kind: "gh" | "git"; readonly call: Call; readonly at: number };

export function appCommandWorld(api: FakeAppsApi, choices: AppWorldChoices = {}) {
	const command = commandWorld(choices.behavior, choices.labels);
	const { github } = command.world;
	github.writer = { login: BUILDER.login, type: "Bot" };
	const { appsFile } = limenPlacesOf(command.parts);
	const store = memoryStore();
	const keys = { builder: testKey(), reviewer: testKey() };
	storeApp(appsFile, { role: "builder", id: BUILDER.id, slug: BUILDER.slug, name: BUILDER.slug });
	store.put(BUILDER.slug, keys.builder.privateKeyPem);
	if (choices.reviewer) {
		storeApp(appsFile, { role: "reviewer", id: REVIEWER.id, slug: REVIEWER.slug, name: REVIEWER.slug });
	}
	if (choices.reviewer && choices.reviewerKey !== false) {
		store.put(REVIEWER.slug, keys.reviewer.privateKeyPem);
	}
	api.installations.splice(0, api.installations.length, { id: INSTALLATION, login: choices.installedOn ?? "octo" });
	api.users.set(BUILDER.login, BUILDER.user);
	api.jwtChecks = [
		{ appId: BUILDER.id, publicKeyPem: keys.builder.publicKeyPem },
		{ appId: REVIEWER.id, publicKeyPem: keys.reviewer.publicKeyPem },
	];
	let offset = 0;
	const now = () => Date.now() + offset;
	const issued: Issued[] = [];
	const refusals = { left: 0 };
	const botOf = (appId: number): FakeUser => ({
		login: appId === BUILDER.id ? BUILDER.login : REVIEWER.login,
		type: "Bot",
	});
	api.issueToken = (appId) => {
		if (refusals.left > 0) {
			refusals.left -= 1;
			return undefined;
		}
		const token = `ghs_FAKE-${appId}-${issued.length + 1}`;
		const expiresAt = now() + HOUR_MS;
		issued.push({ token, appId, expiresAt });
		github.users.set(token, botOf(appId));
		return { token, expiresAt: new Date(expiresAt).toISOString() };
	};
	const used: Used[] = [];
	const events: string[] = [];
	const recorded =
		(kind: Used["kind"], exec: Exec): Exec =>
		(call) => {
			used.push({ kind, call, at: now() });
			events.push(kind);
			return exec(call);
		};
	command.onLine.push((line) => events.push(`line: ${line}`));
	const parts: WatchParts = {
		...command.parts,
		store: () => store,
		api: api.url,
		now,
		...(choices.limits ? { limits: choices.limits } : {}),
		gh: recorded("gh", github.exec),
		git: recorded("git", execOf("git")),
		sleep: async (ms) => {
			offset += choices.clockStepMs ?? 0;
			events.push("sleep");
			await pause(ms);
		},
	};
	return { ...command, parts, appsFile, keys, issued, refusals, used, events, run: () => command.run(parts) };
}
