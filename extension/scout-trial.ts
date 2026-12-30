import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { localScoutFileIn, privateScoutSettings, scoutTrialFileIn } from "./local-scout-grant.ts";
import type { Role } from "./roles.ts";
import { pinnedRipgrep } from "./scout-ripgrep.ts";

const CHECK_WHILE_WAITING_MS = 250;

export const SCOUT_OFFERS = ["baseline", "baseline-rg", "guided", "direct", "optional", "literal", "pattern"] as const;
export type ScoutOffer = (typeof SCOUT_OFFERS)[number];

export type ScoutTrial = {
	readonly offer: ScoutOffer;
	readonly ripgrep?: string;
	readonly signal: AbortSignal;
	current(): boolean;
	stop(): void;
};

export function experimental(session?: ScoutTrial) {
	return session !== undefined && session.offer !== "baseline" && session.offer !== "baseline-rg";
}

export function revision(path: string) {
	try {
		const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
		if (!stat) {
			return "absent";
		}
		if (stat.isFile() && stat.nlink === 1n) {
			return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.ctimeNs}`;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function selection(
	fields: Record<string, unknown>,
	repository: string,
	issue?: number,
): Pick<ScoutTrial, "offer" | "ripgrep"> | undefined {
	const count = Object.keys(fields).length;
	if (count === 2) {
		return { offer: "guided" };
	}
	if (!issue || !Number.isSafeInteger(issue) || issue < 1) {
		return undefined;
	}
	const bit = createHash("sha256").update(`${repository}#${issue}`).digest().readUInt8() % 2;
	if (count === 3 && fields.compare === "availability") {
		return { offer: bit === 1 ? "direct" : "optional" };
	}
	if (count === 4 && fields.compare === "search" && pinnedRipgrep(fields.ripgrep)) {
		return bit === 1 ? { offer: "literal" } : { offer: "pattern", ripgrep: fields.ripgrep };
	}
	return undefined;
}

export async function scoutTrialFor(
	[config]: readonly string[],
	repository: string,
	role: Role,
	issue?: number,
): Promise<ScoutTrial | undefined> {
	if (!config || !isAbsolute(config)) {
		return undefined;
	}
	const path = scoutTrialFileIn(config);
	const grant = localScoutFileIn(config);
	const initial = revision(path);
	const baseline = revision(grant);
	if (!initial || initial === "absent" || !baseline || baseline === "absent") {
		return undefined;
	}
	const settings = await privateScoutSettings(path).catch(() => undefined);
	const fields: Record<string, unknown> = { ...Object(settings) };
	if (fields.repository !== repository || fields.role !== role) {
		return undefined;
	}
	const selected = selection(fields, repository, issue);
	if (!selected) {
		return undefined;
	}
	const controller = new AbortController();
	const stop = () => controller.abort();
	const current = () => {
		if (revision(path) !== initial || revision(grant) !== baseline) {
			stop();
		}
		return !controller.signal.aborted;
	};
	return current() ? { ...selected, signal: controller.signal, current, stop } : undefined;
}

export async function duringTrial<T>(trial: ScoutTrial, work: () => Promise<T>): Promise<T | undefined> {
	if (!trial.current()) {
		return undefined;
	}
	const timer = setInterval(trial.current, CHECK_WHILE_WAITING_MS);
	try {
		const result = await work();
		return trial.current() ? result : undefined;
	} finally {
		clearInterval(timer);
	}
}
