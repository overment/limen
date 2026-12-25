import { createHash } from "node:crypto";
import { fieldsOf, listOf, parseJson, textIn } from "../github/api-json.ts";
import { bytesOfAFile, saysNotFound } from "../github/contents-api.ts";
import type { EntryAtACommit } from "../github/project-text.ts";
import { type Exec, firstLineOf, succeeded } from "../host/exec.ts";
import type { MergeMethod } from "../loop/world.ts";

type MergeMethods = Readonly<Record<MergeMethod, boolean>>;
type RepositoryFacts = {
	readonly name: string;
	readonly isPrivate: boolean;
	readonly privateVisibility: boolean;
	readonly defaultBranch: string;
	readonly hasIssues: boolean;
	readonly mergeMethods: MergeMethods | undefined;
};
export type RepositoryRead =
	| { readonly facts: RepositoryFacts }
	| { readonly problem: string; readonly notFound: boolean };

const FIELD_OF_A_METHOD: Readonly<Record<MergeMethod, string>> = {
	squash: "allow_squash_merge",
	merge: "allow_merge_commit",
	rebase: "allow_rebase_merge",
};

function mergeMethodsIn(fields: Readonly<Record<string, unknown>>): MergeMethods | undefined {
	const { squash, merge, rebase } = FIELD_OF_A_METHOD;
	const values = [fields[squash], fields[merge], fields[rebase]];
	if (!values.every((value) => typeof value === "boolean")) {
		return undefined;
	}
	return { squash: fields[squash] === true, merge: fields[merge] === true, rebase: fields[rebase] === true };
}

export function readRepository(gh: Exec, repository: string): RepositoryRead {
	const answer = gh({ argv: ["api", `repos/${repository}`] });
	if (answer.status !== 0) {
		return { problem: firstLineOf(answer.stderr || answer.stdout), notFound: saysNotFound(answer) };
	}
	const what = `the repository ${repository}`;
	const fields = fieldsOf(parseJson(answer.stdout, what), what);
	return {
		facts: {
			name: textIn(fields, "full_name", what),
			isPrivate: fields.private === true,
			privateVisibility: fields.visibility === "private",
			defaultBranch: textIn(fields, "default_branch", what),
			hasIssues: fields.has_issues === true,
			mergeMethods: mergeMethodsIn(fields),
		},
	};
}

type EntryKind = "file" | "dir" | "symlink" | "submodule";
export type TopLevelEntry = { readonly name: string; readonly kind: EntryKind };
export type FileRead =
	| { readonly found: false }
	| { readonly found: true; readonly kind: "file"; readonly text: string }
	| { readonly found: true; readonly kind: "other" };

const KINDS: readonly EntryKind[] = ["file", "dir", "symlink", "submodule"];

const inTheUrl = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export function readContents(gh: Exec, repository: string, path: string, commit?: string): unknown {
	const what = path === "" ? `the top level of ${repository}` : `${path} of ${repository}`;
	const where = path === "" ? `repos/${repository}/contents` : `repos/${repository}/contents/${inTheUrl(path)}`;
	const ref = commit === undefined ? "" : `?ref=${commit}`;
	const answer = gh({ argv: ["api", where + ref] });
	if (saysNotFound(answer)) {
		return undefined;
	}
	return parseJson(succeeded(answer, `the read of ${what}`), what);
}

export function readTopLevel(gh: Exec, repository: string): readonly TopLevelEntry[] {
	const what = `the top level of ${repository}`;
	const listed = readContents(gh, repository, "");
	return listed === undefined
		? []
		: listOf(listed, what).flatMap((entry) => {
				const fields = fieldsOf(entry, `an entry of ${what}`);
				const kind = KINDS.find((each) => each === fields.type);
				return kind === undefined ? [] : [{ name: textIn(fields, "name", what), kind }];
			});
}

export function fileOfContents(read: unknown, what: string): FileRead {
	if (read === undefined) {
		return { found: false };
	}
	if (Array.isArray(read)) {
		return { found: true, kind: "other" };
	}
	const fields = fieldsOf(read, what);
	const bytes = fields.type === "file" ? bytesOfAFile(fields) : undefined;
	return bytes === undefined
		? { found: true, kind: "other" }
		: { found: true, kind: "file", text: bytes.toString("utf8") };
}

export type EntryRead = EntryAtACommit | { readonly kind: "over-the-contents-api"; readonly size: number };

type KindThatIsNoFile = Exclude<EntryAtACommit["kind"], "file">;

const KIND_OF_A_TYPE: Readonly<Record<string, KindThatIsNoFile>> = {
	symlink: "link",
	submodule: "submodule",
	dir: "folder",
};

function gitBlobHashOf(bytes: Uint8Array): string {
	return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

export function entryOfContents(read: unknown, path: string): EntryRead {
	if (read === undefined) {
		return { kind: "missing" };
	}
	if (Array.isArray(read)) {
		return { kind: "folder" };
	}
	const what = `the entry ${path}`;
	const fields = fieldsOf(read, what);
	const kind = typeof fields.type === "string" ? KIND_OF_A_TYPE[fields.type] : undefined;
	if (kind !== undefined) {
		return { kind };
	}
	if (fields.type !== "file") {
		throw new Error(`${what} has the type ${JSON.stringify(fields.type)}, which is not known.`);
	}
	const bytes = bytesOfAFile(fields);
	if (bytes !== undefined) {
		const aLinkThatGitHubFollowed = fields.sha !== gitBlobHashOf(bytes);
		return aLinkThatGitHubFollowed ? { kind: "link" } : { kind: "file", bytes };
	}
	return { kind: "over-the-contents-api", size: typeof fields.size === "number" ? fields.size : 0 };
}
