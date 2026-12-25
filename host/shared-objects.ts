import { rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Exec, execOf, succeeded } from "./exec.ts";
import { refuseADamagedPack } from "./pack-checksum.ts";

export type Sharing = {
	readonly whyNot: (copy: string, to: string) => string | undefined;
	readonly take: (git: Exec, copy: string, to: string) => void;
};
type CloneOfFiles = { readonly binary: string; readonly options: readonly string[] };

const CLONE_OF_FILES: Partial<Record<NodeJS.Platform, CloneOfFiles>> = {
	darwin: { binary: "/bin/cp", options: ["-cR"] },
	linux: { binary: "cp", options: ["-R", "--reflink=always"] },
};
const FILE_OF_EACH_COPY = "HEAD";
const EACH_OBJECT_THAT_A_BRANCH_NEEDS_IS_HERE = ["fsck", "--connectivity-only", "--no-dangling", "--no-progress"];

const eachFileIn = (folder: string) => `${folder}/.`;
const deviceOf = (path: string) => statSync(path).dev;

function cloneFiles({ binary, options }: CloneOfFiles, from: string, to: string): void {
	succeeded(execOf(binary)({ argv: [...options, from, to] }), "the clone of files on the disk");
}

function whyNoCloneOfOneFile(files: CloneOfFiles, copy: string, to: string): string | undefined {
	const trial = `${to}.trial`;
	try {
		cloneFiles(files, join(copy, FILE_OF_EACH_COPY), trial);
		return undefined;
	} catch {
		return "the disk cannot clone files";
	} finally {
		rmSync(trial, { force: true });
	}
}

export function sharingOn(platform: string): Sharing {
	const files = Object.entries(CLONE_OF_FILES).find(([name]) => name === platform)?.[1];
	return {
		whyNot: (copy, to) => {
			if (!files) {
				return `Limen knows no clone of files on ${platform}`;
			}
			if (deviceOf(join(copy, "objects")) !== deviceOf(dirname(to))) {
				return "the local copy is on another volume";
			}
			return whyNoCloneOfOneFile(files, copy, to);
		},
		take: (git, copy, to) => {
			if (!files) {
				throw new Error(`Limen knows no clone of files on ${platform}`);
			}
			const objects = join(to, ".git", "objects");
			cloneFiles(files, eachFileIn(join(copy, "objects")), objects);
			rmSync(join(objects, "info", "alternates"));
			succeeded(git({ argv: EACH_OBJECT_THAT_A_BRANCH_NEEDS_IS_HERE, cwd: to }), "git fsck");
			refuseADamagedPack(git, to);
		},
	};
}
