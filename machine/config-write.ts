import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isRecord } from "../apps/api.ts";
import { sameName } from "../github/names.ts";
import { configOfContent, type MachineConfig, parseMachineConfig, thisMachine } from "../host/config.ts";
import { messageOf } from "../host/error-facts.ts";
import type { MachineOfTheSandbox } from "../host/sandbox-choice.ts";

type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [name: string]: JsonValue };
export type ConfigChange =
	| { readonly kind: "set"; readonly field: string; readonly value: JsonValue }
	| { readonly kind: "add-repository"; readonly repository: string; readonly asked?: string };
type Fields = Readonly<Record<string, unknown>>;

const MOST_LEVELS_OF_A_FIELD = 2;

function withField(content: Fields, field: string, value: JsonValue): Fields | string {
	const path = field.split(".");
	const [top = "", inner] = path;
	if (path.length > MOST_LEVELS_OF_A_FIELD || path.some((name) => name === "")) {
		return `the field "${field}" is not a field of the configuration`;
	}
	if (inner === undefined) {
		return { ...content, [top]: value };
	}
	const parent = content[top] ?? {};
	if (!isRecord(parent)) {
		return `the field "${top}" is not an object, so "${field}" cannot be set`;
	}
	return { ...content, [top]: { ...parent, [inner]: value } };
}

function repositoriesOf(content: Fields): readonly unknown[] | string {
	const list = content.repositories ?? [];
	return Array.isArray(list) ? list : 'the field "repositories" is not a list';
}

const names = (entry: unknown, repository: string) => typeof entry === "string" && sameName(entry, repository);

function changedContent(content: Fields, change: ConfigChange): Fields | string {
	if (change.kind === "set") {
		return withField(content, change.field, change.value);
	}
	const list = repositoriesOf(content);
	if (typeof list === "string") {
		return list;
	}
	const { asked, repository } = change;
	if (asked && isRecord(content.targetBranches)) {
		const targets = Object.keys(content.targetBranches);
		if (targets.some((name) => sameName(name, asked) || sameName(name, repository))) {
			return "The route changed. Check targetBranches and plan again.";
		}
	}
	const listed = list.some((entry) => names(entry, change.repository));
	return listed ? content : { ...content, repositories: [...list, change.repository] };
}

type ConfigWrite = { readonly config: MachineConfig; readonly changed: boolean } | { readonly refused: string };

const OWNER_ONLY_FOLDER = 0o700;

function contentOf(file: string): Fields | string {
	if (!existsSync(file)) {
		return {};
	}
	let content: unknown;
	try {
		content = parseMachineConfig(readFileSync(file, "utf8"));
	} catch (error) {
		return `${file} is not JSON: ${messageOf(error)}. It stays as it is.`;
	}
	return isRecord(content) ? content : `${file}: the file must hold one JSON object. It stays as it is.`;
}

function writeWhole(file: string, content: Fields) {
	const folder = dirname(file);
	mkdirSync(folder, { recursive: true, mode: OWNER_ONLY_FOLDER });
	const unfinished = join(folder, `.${basename(file)}.${process.pid}.tmp`);
	try {
		writeFileSync(unfinished, `${JSON.stringify(content, null, "\t")}\n`);
		renameSync(unfinished, file);
	} finally {
		rmSync(unfinished, { force: true });
	}
}

export function changeConfig(
	file: string,
	change: ConfigChange | readonly ConfigChange[],
	machine: MachineOfTheSandbox = thisMachine(),
): ConfigWrite {
	const before = contentOf(file);
	if (typeof before === "string") {
		return { refused: before };
	}
	const changes: readonly ConfigChange[] = "kind" in change ? [change] : change;
	const after = changes.reduce<Fields | string>(
		(content, each) => (typeof content === "string" ? content : changedContent(content, each)),
		before,
	);
	if (typeof after === "string") {
		return { refused: `${file}: ${after}. The file stays as it is.` };
	}
	const config = configOfContent(file, after, machine);
	if (typeof config === "string") {
		return { refused: `${config} The file stays as it is.` };
	}
	const changed = JSON.stringify(after) !== JSON.stringify(before);
	if (changed) {
		writeWhole(file, after);
	}
	return { config, changed };
}
