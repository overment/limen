import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { type SandboxPlan, SHELL_IN_THE_SANDBOX, shellQuoted } from "./sandbox-plan.ts";

type SystemLink = { readonly path: string; readonly target: string };
export type LinuxSystem = {
	readonly folders: readonly string[];
	readonly links: readonly SystemLink[];
	readonly files: readonly string[];
};
export type VariablesOfACommand = Readonly<Record<string, string>>;

const SYSTEM_FOLDERS_A_COMMAND_READS = ["/usr", "/etc", "/opt", "/snap"] as const;
const ROOT_ENTRIES_THAT_MAY_BE_LINKS = ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"] as const;
const FILE_OF_NAME_RESOLUTION = "/etc/resolv.conf";
export const BWRAP = "/usr/bin/bwrap";
const SHELL_WITH_NO_FILE_OF_THE_SYSTEM = ["--norc", "--noprofile"] as const;
const FILES_OF_GIT_THAT_A_COMMAND_CANNOT_WRITE = ["config", "hooks", "info", "objects/info"] as const;
const FILE_THAT_POINTS_GIT_ELSEWHERE = "commondir";
const NAMESPACES_AND_SESSION = [
	"--unshare-user",
	"--unshare-pid",
	"--unshare-ipc",
	"--unshare-uts",
	"--unshare-cgroup-try",
	"--die-with-parent",
	"--new-session",
];
const FILES_OF_A_TOKEN_OF_CARGO = ["credentials", "credentials.toml"] as const;
const FOLDER_OF_CARGO = ".cargo";
const NOTHING = "/dev/null";
const TEMP_OF_THE_SYSTEM = "/tmp";
const ONLY_PASS_THROUGH = "0111";
const NO_ACCESS = "0000";
const ROOT = "/";

const isWithin = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);

function rootEntryOf(path: string): { readonly link?: SystemLink; readonly folder?: string } {
	if (!existsSync(path)) {
		return {};
	}
	return lstatSync(path).isSymbolicLink() ? { link: { path, target: readlinkSync(path) } } : { folder: path };
}

export function linuxSystemOf(): LinuxSystem {
	const entries = ROOT_ENTRIES_THAT_MAY_BE_LINKS.map(rootEntryOf);
	const resolver = existsSync(FILE_OF_NAME_RESOLUTION) ? realpathSync(FILE_OF_NAME_RESOLUTION) : undefined;
	const outsideTheSystemFolders =
		resolver !== undefined && !SYSTEM_FOLDERS_A_COMMAND_READS.some((root) => isWithin(resolver, root));
	return {
		folders: [...SYSTEM_FOLDERS_A_COMMAND_READS, ...entries.flatMap(({ folder }) => (folder ? [folder] : []))],
		links: entries.flatMap(({ link }) => (link ? [link] : [])),
		files: outsideTheSystemFolders ? [resolver] : [],
	};
}

const pairs = (flag: string, paths: readonly string[]) => paths.flatMap((path) => [flag, path, path]);

function hiding(plan: SandboxPlan, system: LinuxSystem): string[] {
	const readable = [...system.folders, ...plan.folders.readOnly, ...plan.folders.writableOfTheMachine];
	const insideAReadableFolder = (path: string) => readable.some((root) => isWithin(path, root));
	const hidden = plan.folders.hidden.filter(
		(folder) => insideAReadableFolder(folder) || plan.folders.readOnly.some((path) => isWithin(path, folder)),
	);
	const record = insideAReadableFolder(plan.folders.record) ? [plan.folders.record] : [];
	return [
		...hidden.flatMap((folder) => ["--perms", ONLY_PASS_THROUGH, "--tmpfs", folder]),
		...record.flatMap((folder) => ["--perms", NO_ACCESS, "--tmpfs", folder]),
	];
}

function tokensOfCargoIn(folders: readonly string[]): string[] {
	const cargoFolders = folders.flatMap((folder) =>
		basename(folder) === FOLDER_OF_CARGO ? [folder] : [join(folder, FOLDER_OF_CARGO)],
	);
	const files = cargoFolders.flatMap((folder) => FILES_OF_A_TOKEN_OF_CARGO.map((name) => join(folder, name)));
	return files.filter((file) => existsSync(file)).flatMap((file) => ["--ro-bind", NOTHING, file]);
}

const foldersAboveTheRun = (ownerHome: string) => [dirname(ownerHome), ownerHome].filter((folder) => folder !== ROOT);

function gitOfTheCheckout(code: string): string[] {
	const git = join(code, ".git");
	const readOnly = FILES_OF_GIT_THAT_A_COMMAND_CANNOT_WRITE.map((name) => join(git, name));
	return [...pairs("--bind-try", [git]), ...pairs("--ro-bind-try", readOnly)];
}

export function bwrapArguments(plan: SandboxPlan, system: LinuxSystem, variables: VariablesOfACommand): string[] {
	const { work, code, writable, writableOfTheMachine, shared, readOnly } = plan.folders;
	return [
		...NAMESPACES_AND_SESSION,
		"--clearenv",
		...Object.entries(variables).flatMap(([name, value]) => ["--setenv", name, value]),
		...pairs("--ro-bind-try", system.folders),
		...system.links.flatMap(({ path, target }) => ["--symlink", target, path]),
		...pairs("--ro-bind", system.files),
		...["--proc", "/proc", "--dev", "/dev", "--tmpfs", TEMP_OF_THE_SYSTEM],
		...foldersAboveTheRun(plan.ownerHome).flatMap((folder) => ["--perms", ONLY_PASS_THROUGH, "--dir", folder]),
		...pairs("--ro-bind-try", readOnly),
		...pairs("--bind", writableOfTheMachine),
		...tokensOfCargoIn([...readOnly, ...writableOfTheMachine]),
		...hiding(plan, system),
		...pairs("--ro-bind", [work]),
		...pairs("--bind", [code]),
		...gitOfTheCheckout(code),
		...pairs("--bind", [...writable.filter((folder) => folder !== code), ...shared]),
		...["--remount-ro", "/", "--chdir", code],
	];
}

export function bwrapCommand(
	plan: SandboxPlan,
	system: LinuxSystem,
	variables: VariablesOfACommand,
	command: string,
): string {
	const shell = [SHELL_IN_THE_SANDBOX, ...SHELL_WITH_NO_FILE_OF_THE_SYSTEM, "-c", command];
	const sandboxed = [BWRAP, ...bwrapArguments(plan, system, variables), ...shell].map(shellQuoted);
	const pointer = shellQuoted(join(plan.code, ".git", FILE_THAT_POINTS_GIT_ELSEWHERE));
	return `${sandboxed.join(" ")}; limen_status=$?; rm -f -- ${pointer}; exit "$limen_status"`;
}
