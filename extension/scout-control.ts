import { isAbsolute } from "node:path";
import {
	localScoutFileIn,
	localScoutFor,
	privateScoutSettings,
	scoutControlFileIn,
	scoutSearchFileIn,
} from "./local-scout-grant.ts";
import type { Role } from "./roles.ts";
import { pinnedRipgrep } from "./scout-ripgrep.ts";
import { revision, type ScoutTrial, scoutTrialFor } from "./scout-trial.ts";

async function enabled(path: string, initial: string) {
	if (initial === "absent") {
		return true;
	}
	const value = await privateScoutSettings(path).catch(() => undefined);
	return (
		value &&
		typeof value === "object" &&
		Object.keys(value).length === 1 &&
		"enabled" in value &&
		value.enabled === true
	);
}

async function searchPin(path: string) {
	const value = await privateScoutSettings(path).catch(() => undefined);
	if (
		value &&
		typeof value === "object" &&
		Object.keys(value).length === 1 &&
		"ripgrep" in value &&
		pinnedRipgrep(value.ripgrep)
	) {
		return value.ripgrep;
	}
	return undefined;
}

export async function scoutSessionFor(hidden: readonly string[], repository: string, role: Role, issue?: number) {
	const [config] = hidden;
	if (!config || !isAbsolute(config)) {
		return undefined;
	}
	const control = scoutControlFileIn(config);
	const file = localScoutFileIn(config);
	const search = scoutSearchFileIn(config);
	const initial = revision(control);
	const granted = revision(file);
	if (!initial || !granted || granted === "absent" || !(await enabled(control, initial))) {
		return undefined;
	}
	const grant = await localScoutFor(hidden, repository, role);
	if (!grant) {
		return undefined;
	}
	const trial = await scoutTrialFor(hidden, repository, role, issue);
	const pin = revision(search);
	const ripgrep = trial ? trial.ripgrep : await searchPin(search);
	const controller = new AbortController();
	const stop = () => {
		controller.abort();
		trial?.stop();
	};
	const current = () => {
		if (
			revision(control) !== initial ||
			revision(file) !== granted ||
			(trial && !trial.current()) ||
			(!trial && ripgrep && (!pin || revision(search) !== pin))
		) {
			stop();
		}
		return !controller.signal.aborted;
	};
	const baseline = ripgrep ? "baseline-rg" : "baseline";
	const session: ScoutTrial = {
		offer: trial?.offer ?? baseline,
		...(ripgrep ? { ripgrep } : {}),
		signal: controller.signal,
		stop,
		current,
	};
	return current() ? { grant, session } : undefined;
}
