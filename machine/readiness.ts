import { type ReadinessFixture, readReadinessFixture } from "./readiness-fixture.ts";
import { type Observation, workspaceCompatibility } from "./workspace-compatibility.ts";

type State = "present" | "absent" | "incompatible" | "forbidden" | "stale" | "unverified";
type Finding = {
	readonly state: State;
	readonly reason: string;
	readonly responsible: "operator" | "maintainer";
	readonly next: string;
	readonly resource?: string;
};
type Capability = { readonly name: string; readonly required: boolean; readonly findings: readonly Finding[] };

const operator = (state: State, reason: string, next: string): Finding => ({
	state,
	reason,
	responsible: "operator",
	next,
});
const WORKSPACE = {
	"not-granted": operator("forbidden", "No matching grant", "Review the repository and trust scope."),
	"use-denied": operator("forbidden", "Use denied", "Review the use policy or choose a permitted machine."),
	"unknown-capability": operator(
		"unverified",
		"No job observation",
		"Obtain evidence from the isolated job environment.",
	),
	"missing-capability": operator("absent", "Missing in the job", "Check the approved machine setup."),
	incompatible: operator(
		"incompatible",
		"Recipe or operating profile mismatch",
		"Compare the granted and job versions, ABI and isolation.",
	),
	"input-limit": operator(
		"unverified",
		"Input inventory exceeds the supported bounds",
		"Report the complete inventory size. Do not truncate or retry as a cache miss.",
	),
	"unverified-inputs": operator(
		"unverified",
		"Candidate inputs not proven",
		"Verify complete inputs in a private checkout.",
	),
	"missing-snapshot": operator("absent", "Cache miss", "Locate an approved prepared snapshot for this candidate."),
	"unverified-snapshot": operator("unverified", "Unverified snapshot", "Verify snapshot provenance and integrity."),
	"stale-snapshot": operator(
		"stale",
		"Snapshot key mismatch",
		"Find a verified snapshot for the current inputs and grant.",
	),
	prepared: operator(
		"present",
		"Verified match and usable job resources",
		"Confirm in a private checkout before relying on it.",
	),
};
const ABSENT = {
	program: operator("absent", "Program missing in the job", "Check the granted version on the isolated job path."),
	"offline-release": operator(
		"absent",
		"Package manager release unavailable offline",
		"Check the approved offline bundle for the pinned release.",
	),
	"project-dependency": {
		state: "absent",
		reason: "Missing project-local dependency",
		responsible: "maintainer",
		next: "Check the manifest and lock against the prepared layout.",
	},
	"isolated-display": operator(
		"absent",
		"No isolated display",
		"Check the job's display allocation, not the host desktop.",
	),
} as const;
const CHECK = {
	forbidden: operator("forbidden", "Job access denied", "Review isolation policy without widening access."),
	"lookup-only": operator("unverified", "Binary lookup only", "Verify actual use inside the job environment."),
	failed: operator("incompatible", "Job resource check ran and failed", "Investigate the failed check in isolation."),
	unknown: operator("unverified", "Job resource not verified", "Confirm usability in the isolated job environment."),
};

function currentObservations({ target, grants, evidence }: ReadinessFixture) {
	const observations = new Map<string, Observation | "missing">();
	const stale = new Set<string>();
	for (const [name, observed] of evidence) {
		if (!observed) {
			continue;
		}
		const { machine, repository, trust, tree, assessment } = observed.target;
		if (machine !== target.machine || repository !== target.repository || trust !== target.trust) {
			continue;
		}
		const wrongTree = tree !== target.tree || (observed.workspace !== "missing" && observed.workspace.tree !== tree);
		if (wrongTree || assessment !== target.assessment || observed.revision !== grants.get(name)?.revision) {
			stale.add(name);
			continue;
		}
		observations.set(name, observed.workspace);
	}
	return { observations, stale };
}

function resourceFindings({ grants, evidence }: ReadinessFixture, name: string) {
	const checks = evidence.get(name)?.checks;
	const findings: Finding[] = [];
	for (const resource of grants.get(name)?.needs ?? []) {
		const result = checks?.get(resource) ?? "unknown";
		if (result !== "usable") {
			const gap = result === "absent" ? ABSENT[resource] : CHECK[result];
			findings.push({ resource, ...gap });
		}
	}
	return findings;
}

function assess(fixture: ReadinessFixture) {
	const { defaultBranch, target, grants } = fixture;
	const { observations, stale } = currentObservations(fixture);
	const decision = workspaceCompatibility({
		defaultBranch,
		scope: target,
		candidateTree: target.tree,
		mode: "no-install",
		grants,
		observations,
	});
	if (!("capabilities" in decision)) {
		return report(decision.state);
	}
	const capabilities = decision.capabilities.map(({ name, required, reason }) => {
		const grant = grants.get(name);
		if (!grant || reason === "not-granted") {
			return { name, required, findings: [WORKSPACE["not-granted"]] };
		}
		if (!grant.use) {
			return { name, required, findings: [WORKSPACE["use-denied"]] };
		}
		if (stale.has(name)) {
			const old = operator("stale", "Observation for an earlier assessment, grant or tree", "Refresh job evidence.");
			return { name, required, findings: [old] };
		}
		const findings = reason === "prepared" ? [] : [WORKSPACE[reason]];
		if (observations.has(name)) {
			findings.push(...resourceFindings(fixture, name));
		}
		return { name, required, findings: findings.length ? findings : [WORKSPACE.prepared] };
	});
	const satisfied = capabilities.every((item) => !item.required || item.findings.every((f) => f.state === "present"));
	return report(satisfied ? "satisfied" : "unavailable", capabilities);
}

const DETAILS = {
	missing: "No declaration. Existing behavior applies.",
	invalid: "Invalid declaration. Repository maintainer: correct the default-branch declaration.",
	unknown: "Declaration unverified. Operator: verify the default branch and schema.",
	"invalid-fixture": "Evidence unverified. Operator: check the fixture format and read limits.",
	unavailable: "Required prerequisites are not proven.",
	satisfied: "Required prerequisites match in this fixture only.",
};

function report(state: keyof typeof DETAILS, capabilities: readonly Capability[] = []) {
	return {
		scope: "synthetic",
		state,
		detail: DETAILS[state],
		capabilities,
		pending:
			"Private checkout still needed to confirm local dependencies, layout and project checks. No project check ran.",
	};
}

export async function readinessReport(file: string) {
	let fixture: ReadinessFixture;
	try {
		fixture = await readReadinessFixture(file);
	} catch {
		return report("invalid-fixture");
	}
	return assess(fixture);
}
