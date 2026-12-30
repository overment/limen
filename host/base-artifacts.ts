import { hash } from "node:crypto";
import {
	type BigIntStats,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, release } from "node:os";
import { dirname, join } from "node:path";
import { commandEnvironment, developerToolsOf, pathOfCommands } from "../extension/sandbox-plan.ts";
import { artifactsOf } from "../extension/work-folder.ts";
import type { NewestBase, Poll } from "../github/poll.ts";
import type { ArtifactRecipe } from "./artifact-config.ts";
import { generatorPath } from "./artifact-step.ts";
import { FULL_COMMIT } from "./build.ts";
import { readRunsFolder, runsToDrain } from "./machine.ts";
import { privateFolder, privateInventory } from "./private-inventory.ts";
import type { SandboxChoice } from "./sandbox-choice.ts";
import type { Host } from "./tick-state.ts";
import type { Workspace } from "./workspace.ts";

export type ArtifactBase = NewestBase & { readonly repositoryId: number };
type Project = Pick<Host, "repository" | "runsRoot" | "targetBranch" | "sandbox" | "baseArtifacts">;
type Inventory = ReturnType<typeof privateInventory>;
const CONTENT = "content";
const RECEIPT = "receipt.json";
const PRIVATE = { mode: 0o700 };

function checkEntry(info: BigIntStats) {
	const permissions = info.mode & 0o7777n;
	const safe = info.isDirectory() ? permissions === 0o700n : permissions === 0o400n || permissions === 0o500n;
	if (!safe || info.uid !== BigInt(process.getuid?.() ?? -1)) {
		throw Error("Unsafe base artifact permissions");
	}
}

function privateDirectory(path: string) {
	checkEntry(privateFolder(path));
}

function cacheOf({ repository, runsRoot }: Project, repositoryId: number, create: boolean) {
	const parent = join(realpathSync(runsRoot), ".base-artifacts");
	const cache = join(parent, hash("sha256", JSON.stringify([repository.toLowerCase(), repositoryId])));
	for (const path of [parent, cache]) {
		if (create && !lstatSync(path, { throwIfNoEntry: false })) {
			mkdirSync(path, PRIVATE);
		}
		privateDirectory(path);
	}
	return cache;
}

export function artifactBaseOf(
	poll: Pick<Poll, "repositoryId" | "newestBase"> | undefined,
	workspace?: Pick<Workspace, "defaultBranch" | "base">,
): ArtifactBase | undefined {
	const base = poll?.newestBase;
	if (!base || poll.repositoryId === undefined) {
		return undefined;
	}
	if (workspace && (workspace.defaultBranch !== base.branch || workspace.base !== base.commit)) {
		return undefined;
	}
	return { ...base, repositoryId: poll.repositoryId };
}

function generatorEnvironment({ name }: SandboxChoice) {
	if (name === "none") {
		throw Error("No sandbox for base artifacts");
	}
	const environment = process.env;
	const developer = developerToolsOf(environment);
	const path = pathOfCommands({ environment, ownerHome: homedir(), readOnly: [] }, developer?.folder);
	const plan = { path: generatorPath(path), home: "", temp: "", ...(developer ? { developer } : {}) };
	return commandEnvironment(plan, environment, name, {});
}

function inputDigest(recipe: ArtifactRecipe, sandbox: SandboxChoice, env = generatorEnvironment(sandbox)) {
	const { HOME: _home, TMPDIR: _temp, LIMEN_BASE_ARTIFACTS: _output, ...environment } = env;
	if (!recipe.toolchainDigest || !environment.PATH) {
		throw Error("Missing base artifact inputs");
	}
	const inputs = {
		command: recipe.command,
		timeoutMs: recipe.timeoutMs,
		toolchainDigest: recipe.toolchainDigest,
		platform: process.platform,
		arch: process.arch,
		release: release(),
		node: process.version,
		hidden: sandbox.hidden,
		environment,
	};
	return hash("sha256", JSON.stringify(inputs));
}

export function artifactSlot(project: Project, base: ArtifactBase, recipe: ArtifactRecipe, create = false) {
	const { repositoryId, branch, commit } = base;
	if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0 || !FULL_COMMIT.test(commit)) {
		throw Error("Expected a repository ID and a full base commit");
	}
	if (!branch || (project.targetBranch && project.targetBranch !== branch)) {
		throw Error("Cannot confirm the base branch");
	}
	const inputs = inputDigest(recipe, project.sandbox);
	const cache = cacheOf(project, repositoryId, create);
	const slot = join(cache, commit);
	const repository = project.repository.toLowerCase();
	const receipt = (fingerprint: string) =>
		JSON.stringify({ version: 2, repository, repositoryId, branch, commit, inputs, fingerprint });
	function confirmInputs(env?: Record<string, string>) {
		const current = project.baseArtifacts?.();
		if (!current || inputDigest(current, project.sandbox, env) !== inputs) {
			throw Error("Base artifact inputs changed");
		}
	}
	return { cache, slot, receipt, confirmInputs, commit, project, keep: recipe.keep };
}

type Slot = ReturnType<typeof artifactSlot>;

function checkedContents(root: string, receipt: Slot["receipt"]) {
	privateDirectory(root);
	const path = join(root, RECEIPT);
	const info = lstatSync(path, { bigint: true });
	checkEntry(info);
	if (!info.isFile() || info.nlink !== 1n || info.mode & 0o100n || readdirSync(root).length !== 2) {
		throw Error("Invalid base artifact entry");
	}
	const source = join(root, CONTENT);
	privateDirectory(source);
	const inventory = privateInventory(source, checkEntry);
	const expected = receipt(inventory.fingerprint);
	if (info.size !== BigInt(Buffer.byteLength(expected)) || readFileSync(path, "utf8") !== expected) {
		throw Error("Changed base artifacts");
	}
	return inventory;
}

export function verifiedArtifacts({ slot, receipt }: Slot) {
	try {
		return checkedContents(slot, receipt);
	} catch {
		return undefined;
	}
}

function writeSnapshot(path: string, inventory: Inventory) {
	mkdirSync(path, PRIVATE);
	for (const file of inventory.files) {
		const target = join(path, file.path);
		mkdirSync(dirname(target), { ...PRIVATE, recursive: true });
		writeFileSync(target, file.bytes, { flag: "wx", mode: file.mode & 0o111 ? 0o500 : 0o400 });
	}
	return privateInventory(path, checkEntry).fingerprint;
}

export function withBaseArtifacts(
	host: Project,
	sandbox: SandboxChoice,
	base: ArtifactBase | undefined,
	work: string,
): SandboxChoice {
	if (!base || !host.baseArtifacts || sandbox.name === "none" || sandbox.name !== host.sandbox.name) {
		return sandbox;
	}
	try {
		const recipe = host.baseArtifacts();
		if (!recipe) {
			return sandbox;
		}
		const { commit } = base;
		const slot = artifactSlot(host, base, recipe);
		const inventory = verifiedArtifacts(slot);
		if (!inventory) {
			return sandbox;
		}
		const destination = artifactsOf(realpathSync(work), commit);
		const staging = mkdtempSync(join(slot.cache, ".snapshot-"));
		try {
			const copy = join(staging, CONTENT);
			if (writeSnapshot(copy, inventory) !== inventory.fingerprint) {
				return sandbox;
			}
			slot.confirmInputs();
			mkdirSync(dirname(destination), PRIVATE);
			renameSync(copy, destination);
			return { ...sandbox, artifactCommit: commit };
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	} catch {
		return sandbox;
	}
}

function pinnedBases({ runsRoot, repository }: Project) {
	const { runs, others } = readRunsFolder(runsRoot);
	if (others.length) {
		return undefined;
	}
	const pinned = new Set<string>();
	const here = runs.filter(({ facts }) => facts.repository.toLowerCase() === repository.toLowerCase());
	for (const { facts } of runsToDrain(runsRoot, here)) {
		if (!FULL_COMMIT.test(facts.base)) {
			return undefined;
		}
		pinned.add(facts.base);
	}
	return pinned;
}

export function checkReplacement({ slot, project, commit }: Slot) {
	if (!lstatSync(slot, { throwIfNoEntry: false })) {
		return false;
	}
	if (pinnedBases(project)?.has(commit) !== false) {
		throw Error("Cannot retire a possibly active base");
	}
	return true;
}

export function publishArtifacts(entry: Slot, output: string, scratch: string) {
	const { slot, receipt } = entry;
	privateDirectory(scratch);
	const staging = join(scratch, "complete");
	mkdirSync(staging, PRIVATE);
	const fingerprint = writeSnapshot(join(staging, CONTENT), privateInventory(output));
	writeFileSync(join(staging, RECEIPT), receipt(fingerprint), { flag: "wx", mode: 0o400 });
	checkedContents(staging, receipt);
	entry.confirmInputs();
	if (checkReplacement(entry)) {
		renameSync(slot, join(scratch, "replaced"));
	}
	renameSync(staging, slot);
}

export function pruneArtifacts({ cache, keep, project, commit }: Slot, scratch: string) {
	privateDirectory(cache);
	const older = readdirSync(cache).filter((name) => FULL_COMMIT.test(name) && name !== commit);
	if (older.length < keep) {
		return 0;
	}
	const pinned = pinnedBases(project);
	if (!pinned) {
		return 0;
	}
	const entries = older.flatMap((name) => {
		try {
			const folder = lstatSync(join(cache, name), { bigint: true });
			checkEntry(folder);
			return folder.isDirectory() ? [{ name, time: folder.mtimeNs }] : [];
		} catch {
			return [];
		}
	});
	let deferred = older.length - entries.length;
	entries.sort((a, b) => Number(b.time - a.time));
	for (const { name } of entries.slice(keep - 1)) {
		if (pinned.has(name)) {
			continue;
		}
		try {
			renameSync(join(cache, name), join(scratch, name));
		} catch {
			deferred += 1;
		}
	}
	return deferred;
}
