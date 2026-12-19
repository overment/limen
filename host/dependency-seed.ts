import { hash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { execOf } from "./exec.ts";
import { copyLinkedLayout, linkedFingerprint } from "./linked-layout.ts";
import { checkDestination } from "./private-copy.ts";
import { dependencyKey, privateFolder } from "./private-inventory.ts";
import { distinctInputPaths, inputPath, MOST_PRIVATE_FILES } from "./private-paths.ts";
import { type SandboxChoice, textOfTheSandboxSettings } from "./sandbox-choice.ts";

export type Seed = { readonly slot: string; readonly scope: string };
type Inputs = { readonly inputs: readonly string[]; readonly output: string };
const RECEIPT = "receipt.json";
const CONTENT = "content";
const MOST_RECEIPT_BYTES = 96 * 1024;
const HEX = /^[0-9a-f]{64}$/;

export function seedFor(data: string, repository: string, sandbox: SandboxChoice): Seed | undefined {
	if (sandbox.name === "none" || !sandbox.hidden.includes(data)) {
		return undefined;
	}
	const project = repository.toLowerCase();
	const environment = [
		process.platform,
		process.arch,
		process.version,
		process.execPath,
		textOfTheSandboxSettings(sandbox),
	];
	const scope = hash("sha256", JSON.stringify(["linked-v1", project, environment]));
	return { slot: join(data, "dependencies", hash("sha256", project)), scope };
}

function inputKey(root: string, scope: string, { inputs, output }: Inputs) {
	if (!inputPath(output) || output.includes(sep) || !Array.isArray(inputs) || inputs.length > MOST_PRIVATE_FILES) {
		throw Error("Expected a single output and bounded inputs");
	}
	if (!distinctInputPaths(inputs) || !HEX.test(scope)) {
		throw Error("Invalid dependency inputs");
	}
	const present = inputs.filter((name) => name.includes(sep) || lstatSync(join(root, name), { throwIfNoEntry: false }));
	return dependencyKey(root, present, JSON.stringify([scope, output, inputs]));
}

function privateDirectory(path: string) {
	const info = privateFolder(path);
	if (info.uid !== BigInt(process.getuid?.() ?? -1) || (info.mode & 0o077n) !== 0n) {
		throw Error("Expected a private dependency folder");
	}
}

export function saveSeed({ slot, scope }: Seed, trusted: string, paths: Inputs) {
	const parent = dirname(slot);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	privateDirectory(parent);
	if (lstatSync(slot, { throwIfNoEntry: false })) {
		throw Error("Retire the old seed first");
	}
	const key = inputKey(trusted, scope, paths);
	const source = join(trusted, paths.output);
	const fingerprint = linkedFingerprint(source);
	const staging = mkdtempSync(join(parent, ".seed-"));
	try {
		const content = join(staging, CONTENT);
		mkdirSync(content, { mode: 0o700 });
		copyLinkedLayout(source, content, fingerprint, () => undefined);
		if (linkedFingerprint(content) !== fingerprint || inputKey(trusted, scope, paths) !== key) {
			throw Error("Dependency inputs changed during capture");
		}
		const receipt = JSON.stringify({ inputs: paths.inputs, output: paths.output, key, fingerprint });
		writeFileSync(join(staging, RECEIPT), receipt, { flag: "wx", mode: 0o600 });
		renameSync(staging, slot);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function receiptAt(slot: string) {
	privateDirectory(dirname(slot));
	privateDirectory(slot);
	const path = join(slot, RECEIPT);
	const info = lstatSync(path);
	if (!info.isFile() || info.nlink !== 1 || info.size > MOST_RECEIPT_BYTES || (info.mode & 0o077) !== 0) {
		throw Error("Unsafe dependency receipt");
	}
	const text = readFileSync(path, "utf8");
	const { key, fingerprint, inputs, output } = JSON.parse(text);
	if (!HEX.test(key) || !HEX.test(fingerprint) || JSON.stringify({ inputs, output, key, fingerprint }) !== text) {
		throw Error("Invalid dependency receipt");
	}
	return { key, fingerprint, inputs, output, text };
}

export function restoreSeed({ slot, scope }: Seed, checkout: string, requireTime: () => void) {
	const receipt = receiptAt(slot);
	const { key, fingerprint, output } = receipt;
	if (inputKey(checkout, scope, receipt) !== key) {
		return "changed";
	}
	const git = execOf("git", 2000);
	const source = join(slot, CONTENT);
	const copy = { git, checkout, output, key, fingerprint, source };
	checkDestination(copy);
	const ignored = git({ cwd: checkout, argv: ["check-ignore", "-q", "--", `${output}/`] });
	if (ignored.status !== 0) {
		return "not-ignored";
	}
	const staging = mkdtempSync(join(dirname(checkout), ".restore-"));
	try {
		copyLinkedLayout(source, staging, fingerprint, requireTime);
		if (linkedFingerprint(staging, requireTime) !== fingerprint || inputKey(checkout, scope, receipt) !== key) {
			return "changed";
		}
		checkDestination(copy);
		if (receiptAt(slot).text !== receipt.text || existsSync(join(checkout, output))) {
			return "changed";
		}
		requireTime();
		renameSync(staging, join(checkout, output));
		return "restored";
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}
