import { basename, dirname } from "node:path";
import { fieldsOf, listOf } from "../github/api-json.ts";
import { inRunsRoot, smallText } from "../host/preview-tree.ts";
import { MOST_PRIVATE_FILES } from "../host/private-paths.ts";
import type { Observation } from "./workspace-compatibility.ts";
import type { DefaultBranchDeclaration } from "./workspace-declaration.ts";

const MOST_BYTES = 512 * 1024;
const MOST_PATH_BYTES = process.platform === "darwin" ? 1023 : 4095;
const USE_EVIDENCE = new Map([
	["program", "executed"],
	["offline-release", "activated-offline"],
	["project-dependency", "resolved-locally"],
	["isolated-display", "opened-isolated"],
] as const);
const RESOURCES = [...USE_EVIDENCE.keys()];
const GAPS = ["absent", "forbidden", "lookup-only", "failed", "unknown"] as const;

function requireFixture(valid: boolean): asserts valid {
	if (!valid) {
		throw new Error("Invalid readiness fixture");
	}
}

function id(value: unknown) {
	requireFixture(typeof value === "string" && value.length > 0 && value.length <= 256);
	return value;
}

function choice<const T extends readonly string[]>(value: unknown, choices: T): T[number] {
	const match = choices.find((item) => item === value);
	requireFixture(match !== undefined);
	return match;
}

function declarationOf(value: unknown): DefaultBranchDeclaration {
	const branch = fieldsOf(value, "defaultBranch");
	const { state, text } = branch;
	requireFixture(Object.keys(branch).length === (state === "present" ? 2 : 1));
	if (state === "present" && typeof text === "string") {
		return { state, text };
	}
	return { state: choice(state, ["missing", "unknown"]) };
}

function targetOf(value: unknown) {
	const { repository, trust, machine, assessment, tree } = fieldsOf(value, "target");
	return {
		repository: id(repository),
		trust: id(trust),
		machine: id(machine),
		assessment: id(assessment),
		tree: id(tree),
	};
}

function profileOf(value: unknown) {
	const { os, arch, toolchain, runtimeAbi, sandbox } = fieldsOf(value, "profile");
	return { os: id(os), arch: id(arch), toolchain: id(toolchain), runtimeAbi: id(runtimeAbi), sandbox: id(sandbox) };
}

function grantOf(value: unknown) {
	const grant = fieldsOf(value, "grant");
	const { use, provision } = grant;
	requireFixture(typeof use === "boolean" && typeof provision === "boolean");
	const needs = listOf(grant.needs, "needs").map((item) => choice(item, RESOURCES));
	requireFixture(needs.length > 0 && needs.length === new Set(needs).size);
	return {
		repository: id(grant.repository),
		trust: id(grant.trust),
		revision: id(grant.revision),
		recipe: id(grant.recipe),
		product: choice(grant.product, ["dependencies", "build"]),
		profile: profileOf(grant.profile),
		use,
		provision,
		needs,
	};
}

function workspaceOf(value: unknown): Observation | "missing" {
	if (value === "missing") {
		return value;
	}
	const observed = fieldsOf(value, "workspace");
	const snapshot = fieldsOf(observed.snapshot, "snapshot");
	const state = choice(snapshot.state, ["missing", "verified", "unverified"]);
	const rows = listOf(observed.files, "files");
	const coverage = choice(observed.coverage, ["complete", "unknown", "unbounded"]);
	const overflow = rows.length > MOST_PRIVATE_FILES;
	const files = overflow ? [] : rows;
	return {
		profile: profileOf(observed.profile),
		recipe: id(observed.recipe),
		tree: id(observed.tree),
		coverage: overflow ? "unbounded" : coverage,
		files: files.map((item) => {
			const { path, kind, sha256 } = fieldsOf(item, "file");
			return { path: id(path), kind: choice(kind, ["regular", "executable", "unsafe"]), sha256: id(sha256) };
		}),
		snapshot: state === "missing" ? { state } : { state, key: id(snapshot.key) },
	};
}

function evidenceOf(value: unknown) {
	const evidence = fieldsOf(value, "observation");
	if (evidence.source !== "job") {
		return undefined;
	}
	const checks = new Map(
		Object.entries(fieldsOf(evidence.checks, "checks")).map(([name, result]) => {
			const need = choice(name, RESOURCES);
			return [need, result === USE_EVIDENCE.get(need) ? "usable" : choice(result, GAPS)] as const;
		}),
	);
	return {
		target: targetOf(evidence.target),
		revision: id(evidence.revision),
		workspace: workspaceOf(evidence.workspace),
		checks,
	};
}

function byName<T>(value: unknown, decode: (item: unknown) => T) {
	const entries = Object.entries(fieldsOf(value, "capabilities"));
	requireFixture(entries.length <= 16);
	return new Map(entries.map(([name, item]) => [name, decode(item)]));
}

export async function readReadinessFixture(file: string) {
	requireFixture(Buffer.byteLength(file) <= MOST_PATH_BYTES && !file.endsWith("/"));
	const { result, changed } = await inRunsRoot(dirname(file), (folder) =>
		smallText(folder, basename(file), MOST_BYTES),
	);
	requireFixture(!changed && !result.text.includes("\uFFFD"));
	const fixture = fieldsOf(JSON.parse(result.text), "fixture");
	requireFixture(fixture.fixture === 1);
	return {
		defaultBranch: declarationOf(fixture.defaultBranch),
		target: targetOf(fixture.target),
		grants: byName(fixture.grants, grantOf),
		evidence: byName(fixture.observations, evidenceOf),
	};
}

export type ReadinessFixture = Awaited<ReturnType<typeof readReadinessFixture>>;
