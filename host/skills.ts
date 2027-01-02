import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunRecord } from "../extension/record.ts";
import { ROLES, type Role } from "../extension/roles.ts";
import { baseSkills, limenSkills, PROJECT_SKILLS, type SkillSource } from "../extension/skills.ts";
import { objectAt, wrong } from "./config-fields.ts";
import { messageOf } from "./error-facts.ts";
import { type Exec, succeeded } from "./exec.ts";
import type { RunFolder } from "./run-folder.ts";

const PACKAGE_SKILLS = fileURLToPath(new URL("../skills", import.meta.url));
const DEFAULT_ROLES: readonly Role[] = ["builder", "reviewer"];
export type SkillGrant = { readonly limen: readonly Role[]; readonly project: readonly Role[] };
const DEFAULT_GRANT: SkillGrant = { limen: DEFAULT_ROLES, project: [] };

function roles(value: unknown, field: string): readonly Role[] {
	if (value === true) {
		return DEFAULT_ROLES;
	}
	if (!Array.isArray(value) || new Set(value).size !== value.length || !value.every((role) => ROLES.includes(role))) {
		throw wrong(field, `must be true or a list of distinct roles from ${ROLES.join(", ")}`);
	}
	return value;
}

export function skillGrants(value: unknown, repositories: readonly string[]): Readonly<Record<string, SkillGrant>> {
	const grants = objectAt(value, "skills", repositories);
	const result: Record<string, SkillGrant> = {};
	for (const [repository, entry] of Object.entries(grants)) {
		const field = `skills.${repository}`;
		const grant = objectAt(entry, field, ["limen", "project"]);
		result[repository.toLowerCase()] = {
			limen: "limen" in grant ? roles(grant.limen, `${field}.limen`) : DEFAULT_ROLES,
			project: "project" in grant ? roles(grant.project, `${field}.project`) : [],
		};
	}
	return result;
}

type Blob = { readonly path: string; readonly id: string; readonly executable: boolean };

function skillBlob(line: string): Blob {
	const tab = line.indexOf("\t");
	const [mode, type, id] = line.slice(0, tab).split(" ");
	const path = line.slice(tab + 1);
	if (
		!path.startsWith(`${PROJECT_SKILLS}/`) ||
		path.split("/").some((part) => !part || part === "." || part === "..")
	) {
		throw Error(`Expected a file inside ${PROJECT_SKILLS}.`);
	}
	if (!id || type !== "blob" || (mode !== "100644" && mode !== "100755")) {
		throw Error(`Project skills must be regular files, not links or submodules: ${JSON.stringify(path)}.`);
	}
	return { path: path.slice(PROJECT_SKILLS.length + 1), id, executable: mode === "100755" };
}

function snapshot(git: Exec, folder: RunFolder, blobs: readonly Blob[]) {
	const stdin = blobs.map(({ id }) => `${id}\n`).join("");
	const call = { cwd: folder.code, argv: ["cat-file", "--batch"], stdin, stdoutInBase64: true };
	const output = Buffer.from(succeeded(git(call), "reading project skills"), "base64");
	const files = new Map<string, Buffer>();
	let start = 0;
	for (const { path, id, executable } of blobs) {
		const header = output.indexOf("\n", start);
		const [object, kind, size] = output.toString("ascii", start, header).split(" ");
		const end = header + 1 + Number(size);
		if (object !== id || kind !== "blob" || output[end] !== 10) {
			throw Error("Incomplete project skill snapshot.");
		}
		const bytes = output.subarray(header + 1, end);
		const file = join(baseSkills(folder.work), path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, bytes, { flag: "wx", mode: executable ? 0o755 : 0o644 });
		files.set(path, bytes);
		start = end + 1;
	}
	return files;
}

function matchesCheckout(code: string, files: ReadonlyMap<string, Buffer>) {
	const root = join(code, PROJECT_SKILLS);
	const directory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
	if (!directory(dirname(root)) || !directory(root)) {
		return false;
	}
	let matched = 0;
	function matches(folder: string): boolean {
		return readdirSync(join(root, folder), { withFileTypes: true }).every((entry) => {
			const path = join(folder, entry.name);
			if (entry.isDirectory()) {
				return matches(path);
			}
			const base = files.get(path);
			const file = join(root, path);
			matched++;
			return entry.isFile() && base && base.length === lstatSync(file).size && base.equals(readFileSync(file));
		});
	}
	return matches("") && matched === files.size;
}

function hasSkills(folder: string) {
	return lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() && readdirSync(folder).length > 0;
}

export function prepareSkills(
	git: Exec,
	folder: RunFolder,
	record: RunRecord,
	base: string,
	role: Role,
	grant = DEFAULT_GRANT,
	installed = PACKAGE_SKILLS,
): SkillSource[] {
	const selected: SkillSource[] = [];
	if (grant.limen.includes(role) && hasSkills(installed)) {
		const filter = (path: string) => !lstatSync(path).isSymbolicLink();
		cpSync(installed, limenSkills(folder.work), { recursive: true, filter });
		selected.push("limen");
	}
	if (!grant.project.includes(role)) {
		return selected;
	}
	try {
		const argv = ["ls-tree", "-rz", "--full-tree", base, "--", PROJECT_SKILLS];
		const listing = succeeded(git({ cwd: folder.code, argv, stdoutInBase64: true }), "listing project skills");
		const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(listing, "base64"));
		const blobs = text.split("\0").filter(Boolean).map(skillBlob);
		if (!blobs.length) {
			return selected;
		}
		const files = snapshot(git, folder, blobs);
		if (matchesCheckout(folder.code, files)) {
			return [...selected, "checkout"];
		}
		record.log(`Project skills differ in the checkout. Using the snapshot at ${base}.`);
		return [...selected, "base"];
	} catch (error) {
		record.log(`Project skills disabled at ${base}: ${JSON.stringify(messageOf(error))}`);
		return selected;
	}
}
