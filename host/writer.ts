import { readStoredApps, type StoredApp } from "../apps/config.ts";
import type { SecretStore } from "../apps/file-store.ts";
import type { AppRole } from "../apps/manifest.ts";
import { botLoginOf, botUserOf, noReplyEmailOf, tokenForStoredApp } from "../apps/token.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { messageOf } from "./error-facts.ts";
import type { TokenOf } from "./github-token.ts";
import { limenPlacesOf } from "./limen-home.ts";
import type { GitIdentity } from "./workspace.ts";

const NO_REVIEWER_APP_IS_STORED = "no reviewer App is stored";

const noReviewerRunLine = (why: string | undefined) =>
	`No reviewer run starts: ${why ?? NO_REVIEWER_APP_IS_STORED}. A pull request that must get a review waits for the approval of a person.`;

function startLineOf(builder: string, reviewer: StoredApp | undefined, whyNoReviewerRun: string | undefined) {
	if (reviewer && whyNoReviewerRun === undefined) {
		return `Writes to GitHub as ${builder}, the builder App, and reviews as ${botLoginOf(reviewer.slug)}.`;
	}
	return `Writes to GitHub as ${builder}, the builder App. ${noReviewerRunLine(whyNoReviewerRun)}`;
}

type Credential = { readonly token: string; readonly expiresAt: number };

async function credentialOf(parts: WriterParts, app: StoredApp, repositories: readonly string[]): Promise<Credential> {
	const [owner = ""] = (repositories[0] ?? "").split("/");
	const names = repositories.map((repository) => repository.split("/")[1] ?? "");
	try {
		const answer = await tokenForStoredApp(app, { owner, repositories: names, api: parts.api, store: parts.store() });
		const expiresAt = Date.parse(answer.expiresAt);
		if (Number.isNaN(expiresAt)) {
			throw new Error(`GitHub named no end time for the token: "${answer.expiresAt}" is not a time.`);
		}
		return { token: answer.token, expiresAt };
	} catch (error) {
		throw new Error(
			`The ${app.role} App ${app.name} gives no token for ${repositories.join(", ")}: ${messageOf(error)}`,
		);
	}
}

const reasonOf = (error: unknown) => messageOf(error).replace(/\.$/, "");

type Held = { builder: Credential; reviewer: Credential | undefined };
type Covered = Record<AppRole, readonly string[]>;
type StoredAppsOfARun = { readonly builder: StoredApp; readonly reviewer: StoredApp | undefined };

const MINUTE_MS = 60_000;
const RENEW_WHEN_A_TOKEN_HAS_LESS_THAN_MS = 15 * MINUTE_MS;

function renewalOf(parts: WriterParts, apps: StoredAppsOfARun, held: Held, covered: Covered) {
	return async (role: AppRole, more: readonly string[] = []) => {
		const credential = held[role];
		const app = apps[role];
		const due = credential && credential.expiresAt - parts.now() < RENEW_WHEN_A_TOKEN_HAS_LESS_THAN_MS;
		if (app && (more.length > 0 || due)) {
			const wider = [...covered[role], ...more];
			held[role] = await credentialOf(parts, app, wider);
			covered[role] = wider;
		}
	};
}

async function appWriter(parts: WriterParts, requested: Covered, apps: StoredAppsOfARun): Promise<Writer> {
	const covered: Covered = { builder: requested.builder, reviewer: [] };
	const held: Held = { builder: await credentialOf(parts, apps.builder, covered.builder), reviewer: undefined };
	const refused = new Map<string, string>();
	const bot = await botUserOf(parts.api, apps.builder.slug, held.builder.token);
	const renewOne = renewalOf(parts, apps, held, covered);
	const tryReviewer = async (more: readonly string[]) => {
		try {
			await renewOne("reviewer", more);
		} catch (error) {
			const why = reasonOf(error);
			for (const repository of more) {
				refused.set(repository, why);
			}
		}
	};
	await tryReviewer(requested.reviewer);
	const whyIn = (repository: string) => {
		if (!apps.reviewer) {
			return NO_REVIEWER_APP_IS_STORED;
		}
		if (covered.reviewer.includes(repository)) {
			return undefined;
		}
		return (
			refused.get(repository) ?? `the reviewer App had no token for ${repository} before the configuration changed`
		);
	};
	return {
		apps,
		covered,
		login: bot.login,
		reviewerLogin: apps.reviewer ? botLoginOf(apps.reviewer.slug) : undefined,
		commitIdentity: { name: bot.login, email: noReplyEmailOf(bot) },
		whyNoReviewerRunIn: whyIn,
		startLineIn: (repository) => startLineOf(bot.login, apps.reviewer, whyIn(repository)),
		tokenOf: (actor) => (actor === "reviewer" ? (held.reviewer ?? held.builder) : held.builder).token,
		renew: async (reviews) => {
			try {
				await renewOne("builder");
				await renewOne("reviewer");
			} catch (error) {
				return `The token was not renewed: ${messageOf(error)}`;
			}
			for (const repository of covered.builder) {
				if (reviews?.has(repository) && !covered.reviewer.includes(repository)) {
					await tryReviewer([repository]);
				}
			}
			return undefined;
		},
		widen: async (more) => {
			try {
				await renewOne("builder", more);
			} catch (error) {
				return messageOf(error);
			}
			await tryReviewer(more);
			return undefined;
		},
	};
}

export type Writer = {
	readonly apps: StoredAppsOfARun;
	readonly covered: Readonly<Covered>;
	readonly login: string;
	readonly reviewerLogin: string | undefined;
	readonly whyNoReviewerRunIn: (repository: string) => string | undefined;
	readonly commitIdentity: GitIdentity;
	readonly startLineIn: (repository: string) => string;
	readonly tokenOf: TokenOf;
	readonly renew: (reviews?: ReadonlySet<string>) => Promise<string | undefined>;
	readonly widen: (repositories: readonly string[]) => Promise<string | undefined>;
};
export type WriterParts = {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly home: string;
	readonly store: () => SecretStore;
	readonly api: string;
	readonly now: () => number;
};

export const howToGetTheApps = (appsFile: string, keys: string, login = "<login>") =>
	`${COMMAND_NAME} apps create --owner ${login}, or copy ${appsFile} and the folder ${keys} from a machine that has the Apps`;

export function storedAppsOrWhy(parts: WriterParts): StoredAppsOfARun | string {
	try {
		const { appsFile, keys } = limenPlacesOf(parts);
		const { builder, reviewer } = readStoredApps(appsFile);
		if (builder) {
			return { builder, reviewer };
		}
		return `${appsFile} names no builder App, and Limen writes to GitHub only as its Apps. Run ${howToGetTheApps(appsFile, keys)}.`;
	} catch (error) {
		return messageOf(error);
	}
}

export function noBuilderApp(parts: WriterParts): string | undefined {
	const apps = storedAppsOrWhy(parts);
	return typeof apps === "string" ? apps : undefined;
}

export async function writerFor(
	parts: WriterParts,
	builder: readonly string[],
	reviewer: readonly string[] = builder,
	apps = storedAppsOrWhy(parts),
): Promise<Writer | string> {
	if (typeof apps === "string") {
		return apps;
	}
	try {
		return await appWriter(parts, { builder: [...builder], reviewer: [...reviewer] }, apps);
	} catch (error) {
		return messageOf(error);
	}
}
