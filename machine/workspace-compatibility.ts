import { createHash, hash } from "node:crypto";
import { distinctInputPaths, MOST_PRIVATE_FILES } from "../host/private-paths.ts";
import { type DefaultBranchDeclaration, type Requirement, workspaceDeclaration } from "./workspace-declaration.ts";

type Scope = { readonly repository: string; readonly trust: string };
type Profile = {
	readonly os: string;
	readonly arch: string;
	readonly toolchain: string;
	readonly runtimeAbi: string;
	readonly sandbox: string;
};
type Grant = Scope & {
	readonly revision: string;
	readonly use: boolean;
	readonly provision: boolean;
	readonly recipe: string;
	readonly product: "dependencies" | "build";
	readonly profile: Profile;
};

type CandidateFile = {
	readonly path: string;
	readonly kind: "regular" | "executable" | "unsafe";
	readonly sha256: string;
};
export type Observation = {
	readonly profile: Profile;
	readonly tree: string;
	readonly recipe: string;
	readonly coverage: "complete" | "unknown" | "unbounded";
	readonly files: readonly CandidateFile[];
	readonly snapshot:
		| { readonly state: "missing" }
		| { readonly state: "verified" | "unverified"; readonly key: string; readonly fingerprint?: string };
};
export type WorkspaceFacts = {
	readonly defaultBranch: DefaultBranchDeclaration;
	readonly scope: Scope;
	readonly candidateTree: string;
	readonly mode: "no-install" | "allow-install";
	readonly grants: ReadonlyMap<string, Grant>;
	readonly observations: ReadonlyMap<string, Observation | "missing">;
};

type Reason =
	| "not-granted"
	| "unknown-capability"
	| "missing-capability"
	| "incompatible"
	| "unverified-inputs"
	| "input-limit"
	| "use-denied"
	| "missing-snapshot"
	| "unverified-snapshot"
	| "stale-snapshot"
	| "prepared";

type Finding = {
	readonly name: string;
	readonly required: boolean;
	readonly reason: Reason;
	readonly key?: string;
	readonly mayProvision: boolean;
};

const digest = (value: string) => /^[0-9a-f]{64}$/.test(value);
const profileOf = ({ os, arch, toolchain, runtimeAbi, sandbox }: Profile) => [os, arch, toolchain, runtimeAbi, sandbox];

function inputTuples(files: Observation["files"]) {
	const entries = files.map(({ path, kind, sha256 }) => [path, kind, sha256] as const);
	return entries.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function inputsOf(need: Requirement, observed: Observation, facts: WorkspaceFacts) {
	const { inputs: paths, group } = need;
	const { candidateTree: tree } = facts;
	const { coverage, files } = observed;
	if (coverage !== "complete" || !digest(tree) || observed.tree !== tree) {
		return undefined;
	}
	const required = new Set(paths);
	const names = files.map((file) => file.path);
	if (!distinctInputPaths(names)) {
		return undefined;
	}
	for (const file of files) {
		const { path } = file;
		if (!required.delete(path) && !(group && path.startsWith(`${group}/`))) {
			return undefined;
		}
		if ((file.kind !== "regular" && file.kind !== "executable") || !digest(file.sha256)) {
			return undefined;
		}
	}
	if (required.size) {
		return undefined;
	}
	const inputs = inputTuples(files);
	if (!group) {
		return inputs;
	}
	if (inputs.length === paths.length || hash("sha256", JSON.stringify(inputs)) !== tree) {
		return undefined;
	}
	return ["group", group, inputs];
}

function snapshotReason(grant: Grant, snapshot: Observation["snapshot"], key: string): Reason {
	if (!grant.use) {
		return "use-denied";
	}
	if (snapshot.state === "missing") {
		return "missing-snapshot";
	}
	if (snapshot.state !== "verified") {
		return "unverified-snapshot";
	}
	return snapshot.key === key ? "prepared" : "stale-snapshot";
}

function findingOf(facts: WorkspaceFacts, schema: number, requirement: Requirement): Finding {
	const { name, required } = requirement;
	const unavailable = (reason: Reason): Finding => ({ name, required, reason, mayProvision: false });
	const grant = facts.grants.get(name);
	if (!grant || grant.repository !== facts.scope.repository || grant.trust !== facts.scope.trust) {
		return unavailable("not-granted");
	}
	const observed = facts.observations.get(name);
	if (!observed) {
		return unavailable("unknown-capability");
	}
	if (observed === "missing") {
		return unavailable("missing-capability");
	}
	const expected = profileOf(grant.profile);
	const actual = profileOf(observed.profile);
	const scope = [grant.repository, grant.trust, grant.revision, grant.recipe];
	if (
		scope.some((id) => !id) ||
		grant.recipe !== observed.recipe ||
		actual.some((id, i) => !id || id !== expected[i])
	) {
		return unavailable("incompatible");
	}
	if (observed.coverage === "unbounded" || observed.files.length > MOST_PRIVATE_FILES) {
		return unavailable("input-limit");
	}
	const inputs = inputsOf(requirement, observed, facts);
	if (!inputs) {
		return unavailable("unverified-inputs");
	}
	const source = grant.product === "dependencies" ? null : facts.candidateTree;
	const identity = [
		"limen-workspace-v1",
		schema,
		name,
		required,
		scope,
		grant.use,
		grant.provision,
		grant.product,
		actual,
		inputs,
		source,
	];
	const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
	const reason = snapshotReason(grant, observed.snapshot, key);
	const mayProvision = facts.mode === "allow-install" && grant.provision;
	return { name, required, reason, key, mayProvision };
}

export function workspaceCompatibility(facts: WorkspaceFacts) {
	const declaration = workspaceDeclaration(facts.defaultBranch);
	if (declaration.state !== "declared") {
		return declaration;
	}
	const capabilities = declaration.requirements.map((need) => findingOf(facts, declaration.schema, need));
	const compatible = capabilities.every((item) => !item.required || item.reason === "prepared");
	return { state: compatible ? "compatible" : "unavailable", capabilities } as const;
}
