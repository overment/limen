import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { IDENTITY } from "./repository-templates.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

export type FileOfATest = string | Uint8Array | { readonly link: string } | { readonly submodule: string } | null;
export type FilesOfATest = Readonly<Record<string, FileOfATest>>;

const MODE_OF_A_SUBMODULE = "160000";

export const gitIn = (folder: string, ...argv: string[]) =>
	execFileSync("git", argv, { cwd: folder, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();

function put(folder: string, path: string, file: FileOfATest): void {
	const where = join(folder, path);
	rmSync(where, { recursive: true, force: true });
	if (file === null) {
		return;
	}
	mkdirSync(dirname(where), { recursive: true });
	if (typeof file === "string" || file instanceof Uint8Array) {
		writeFileSync(where, file);
		return;
	}
	if ("link" in file) {
		symlinkSync(file.link, where);
	}
}

export function commitFiles(folder: string, files: FilesOfATest, message = "Change the project text"): string {
	for (const [path, file] of Object.entries(files)) {
		put(folder, path, file);
	}
	gitIn(folder, "add", "-A");
	for (const [path, file] of Object.entries(files)) {
		if (file !== null && typeof file === "object" && "submodule" in file) {
			gitIn(folder, "update-index", "--add", "--cacheinfo", `${MODE_OF_A_SUBMODULE},${file.submodule},${path}`);
		}
	}
	gitIn(folder, ...IDENTITY, "commit", "-q", "--allow-empty", "-m", message);
	return gitIn(folder, "rev-parse", "HEAD");
}

export function repositoryWith(files: FilesOfATest): { readonly folder: string; readonly commit: string } {
	const folder = tempFolderOfATest("limen-project-");
	gitIn(folder, "init", "-q", "--initial-branch=main");
	return { folder, commit: commitFiles(folder, files) };
}

export function pushCommit(bare: string, files: FilesOfATest, branch = "main"): string {
	const seed = join(tempFolderOfATest("limen-project-seed-"), "seed");
	gitIn(dirname(seed), "clone", "-q", bare, seed);
	gitIn(seed, "switch", "-q", "-C", branch);
	const commit = commitFiles(seed, files);
	gitIn(seed, "push", "-q", "origin", branch);
	return commit;
}

const RULE = ".github/limen.json";
export const ruleListing = (...context: string[]) => JSON.stringify({ context });
export const MOST_BYTES_OF_THE_PROJECT_TEXT_IN_THE_SPEC = 131_072;
const pathsLongerThanTheTextOfLimenAllows = Array.from(
	{ length: 55 },
	(_, index) => `${"long-folder-name/".repeat(14)}file-${index}.md`,
);

export function sentenceOf(repository: string, commit: string, fault: string | RegExp): RegExp {
	const url = `https://github.com/${repository}`;
	const at = `[\`${commit.slice(0, 7)}\`](${url}/commit/${commit})`;
	const start = `the project text of ${repository} at ${at} cannot be built: `;
	const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	if (typeof fault !== "string") {
		return new RegExp(`^${escaped(start)}${fault.source}$`);
	}
	const link = (path: string, target = path) => `[\`${path}\`](${url}/blob/${commit}/${target})`;
	const named = fault.replace(RULE, link(RULE)).replace("AGENTS.md", link("AGENTS.md"));
	const missing = fault.includes("is not a file of that commit");
	const linked = named.replace(/^"([^"]+)"/, (_, path: string) => link(path, missing ? RULE : path));
	return new RegExp(`^${escaped(start + linked)}$`);
}

export const PROJECT_TEXTS_THAT_CANNOT_BE_BUILT: readonly [string, FilesOfATest, string | RegExp][] = [
	[
		"a wrong rule file",
		{ [RULE]: '{ "context": "a.md" }' },
		`${RULE} has "a.md" in the field "context", which is not a list of paths, so the list in its field "context" is not known`,
	],
	[
		"a rule file that is not JSON",
		{ [RULE]: "{" },
		`${RULE} is not JSON, so the list in its field "context" is not known`,
	],
	[
		"a rule file that is a link",
		{ [RULE]: { link: "../x.json" }, "x.json": "{}" },
		`${RULE} is a link, and no link is followed, so the list in its field "context" is not known`,
	],
	[
		"a listed path that the commit does not hold",
		{ [RULE]: ruleListing("spec/vision.md") },
		`"spec/vision.md" in the field "context" of ${RULE} is not a file of that commit`,
	],
	[
		"a listed path in another case",
		{ [RULE]: ruleListing("readme.md"), "README.md": "R\n" },
		`"readme.md" in the field "context" of ${RULE} is not a file of that commit`,
	],
	[
		"a link",
		{ [RULE]: ruleListing("l.md"), "l.md": { link: "a.md" }, "a.md": "A\n" },
		`"l.md" in the field "context" of ${RULE} is a link, and no link is followed`,
	],
	[
		"a folder",
		{ [RULE]: ruleListing("spec"), "spec/a.md": "A\n" },
		`"spec" in the field "context" of ${RULE} is a folder`,
	],
	[
		"a submodule",
		{ [RULE]: ruleListing("vendor"), vendor: { submodule: "0123456789abcdef0123456789abcdef01234567" } },
		`"vendor" in the field "context" of ${RULE} is a submodule`,
	],
	[
		"a file that is not UTF-8",
		{ [RULE]: ruleListing("a.md"), "a.md": new Uint8Array([0x61, 0xff, 0x0a]) },
		`"a.md" in the field "context" of ${RULE} is not UTF-8 text`,
	],
	[
		"a file with a NUL byte",
		{ [RULE]: ruleListing("a.md"), "a.md": "a\0b\n" },
		`"a.md" in the field "context" of ${RULE} holds a NUL byte, so it is not text`,
	],
	[
		"an AGENTS.md at the root that is a link",
		{ "AGENTS.md": { link: "README.md" }, "README.md": "R\n" },
		"AGENTS.md at the root is a link, and no link is followed",
	],
	[
		"an AGENTS.md at the root that is not text",
		{ "AGENTS.md": new Uint8Array([0xc3, 0x28]) },
		"AGENTS.md at the root is not UTF-8 text",
	],
	[
		"a project text over the budget",
		{ "AGENTS.md": "a".repeat(MOST_BYTES_OF_THE_PROJECT_TEXT_IN_THE_SPEC + 1) },
		"the project text is 131,073 bytes, and the limit is 131,072",
	],
	[
		"paths whose tags take the text that Limen writes over its 15 KB",
		{
			[RULE]: ruleListing(...pathsLongerThanTheTextOfLimenAllows),
			...Object.fromEntries(pathsLongerThanTheTextOfLimenAllows.map((path) => [path, "x\n"])),
		},
		/the text that Limen writes is 1\d,\d{3} bytes, and the limit is 15,360/,
	],
];
