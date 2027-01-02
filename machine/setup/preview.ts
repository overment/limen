import { basename, dirname, resolve, sep } from "node:path";
import { isRecord } from "../../apps/api.ts";
import { NO_SANDBOX, sandboxOfThePlatform } from "../../extension/sandbox-settings.ts";
import { configOfContent, parseMachineConfig } from "../../host/config.ts";
import { codeOf } from "../../host/error-facts.ts";
import { KEYS_FOLDER, limenPlacesOf } from "../../host/limen-home.ts";
import { inRunsRoot, smallText } from "../../host/preview-tree.ts";
import type { WatchParts } from "../../host/watch-hosts.ts";

export type SetupFacts = Pick<WatchParts, "home" | "environment" | "platform">;

const MOST_CONFIG_BYTES = 256 * 1024;
const MOST_APP_BYTES = 64 * 1024;
const MOST_PATH_BYTES = process.platform === "darwin" ? 1023 : 4095;

type State = "absent" | "present" | "invalid" | "unknown";
type AppState = State | "missing-builder" | "missing-reviewer" | "empty";

async function observe<T>(file: string, limit: number, inspect: (text: string) => T): Promise<State | T> {
	if (
		!file.endsWith(".json") ||
		Buffer.byteLength(file) > MOST_PATH_BYTES ||
		file.split(sep).includes("..") ||
		resolve(file).toLowerCase().split(sep).includes(KEYS_FOLDER)
	) {
		return "unknown";
	}
	let text: string;
	try {
		const { result, changed } = await inRunsRoot(dirname(resolve(file)), (parent) =>
			smallText(parent, basename(file), limit),
		);
		if (changed || result.text.includes("\uFFFD")) {
			return "unknown";
		}
		text = result.text;
	} catch (error) {
		return codeOf(error) === "ENOENT" ? "absent" : "unknown";
	}
	try {
		return inspect(text);
	} catch {
		return "invalid";
	}
}

function appEntry(value: unknown) {
	if (!isRecord(value)) {
		return undefined;
	}
	const { id, slug, name } = value;
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
		return undefined;
	}
	if (typeof slug !== "string" || !slug.trim() || typeof name !== "string" || !name.trim()) {
		return undefined;
	}
	return { id, slug: slug.toLowerCase() };
}

function appState(text: string): AppState {
	const entries: unknown = JSON.parse(text);
	if (!isRecord(entries)) {
		return "invalid";
	}
	const builder = appEntry(entries.builder);
	const reviewer = appEntry(entries.reviewer);
	if (("builder" in entries && !builder) || ("reviewer" in entries && !reviewer)) {
		return "invalid";
	}
	if (!builder) {
		return reviewer ? "missing-builder" : "empty";
	}
	if (!reviewer) {
		return "missing-reviewer";
	}
	return builder.id === reviewer.id || builder.slug === reviewer.slug ? "invalid" : "present";
}

function nextStep(machine: State, apps: AppState) {
	if (machine === "invalid" || machine === "unknown" || apps === "invalid" || apps === "unknown") {
		return "repair";
	}
	if (machine === "absent" && apps === "absent") {
		return "tools";
	}
	if (apps !== "present") {
		return "apps";
	}
	return machine === "absent" ? "repository" : "checks";
}

export async function setupPreview(facts: SetupFacts) {
	const sandbox = sandboxOfThePlatform(facts.platform);
	if (sandbox === NO_SANDBOX) {
		return { next: "unsupported" } as const;
	}
	const { configFile, appsFile } = limenPlacesOf(facts);
	const machine = await observe(configFile, MOST_CONFIG_BYTES, (text): State => {
		const config = configOfContent(configFile, parseMachineConfig(text), facts);
		return typeof config === "string" ? "invalid" : "present";
	});
	const apps = await observe(appsFile, MOST_APP_BYTES, appState);
	return { machine, apps, sandbox, next: nextStep(machine, apps) } as const;
}
