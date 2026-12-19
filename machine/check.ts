import { messageOf } from "../host/error-facts.ts";
import { isATimeOut } from "../host/exec.ts";

export type CheckResult =
	| { readonly status: "pass" | "skipped"; readonly detail: string }
	| { readonly status: "fail" | "warning"; readonly detail: string; readonly fix: string };

export type Check = {
	readonly id: string;
	readonly title: string;
	readonly required: boolean;
	readonly needs?: string | readonly string[];
	readonly run: () => CheckResult | Promise<CheckResult>;
};

export type Finding = CheckResult & { readonly id: string; readonly title: string; readonly required: boolean };

export type NextCommand = { readonly command: string; readonly why: string };

export const problemOf = (required: boolean) => (required ? "fail" : "warning");

const FIX_OF_A_CALL_THAT_TIMED_OUT =
	"Run the command again. When the call times out again, look at the network and at the program that the line names.";

const namesOf = (needs: Check["needs"]): readonly string[] => (typeof needs === "string" ? [needs] : (needs ?? []));

function skippedForOneNeed(id: string, before: readonly Finding[]): CheckResult | undefined {
	const needed = before.find((finding) => finding.id === id);
	if (needed === undefined) {
		return { status: "skipped", detail: `It needs the check ${id}, which did not run before it.` };
	}
	if (needed.status === "fail" || needed.status === "skipped") {
		const what = needed.status === "fail" ? "failed" : "was skipped";
		return { status: "skipped", detail: `It needs ${needed.title}, which ${what}.` };
	}
	return undefined;
}

function skippedForWhatItNeeds(check: Check, before: readonly Finding[]): CheckResult | undefined {
	for (const id of namesOf(check.needs)) {
		const skipped = skippedForOneNeed(id, before);
		if (skipped !== undefined) {
			return skipped;
		}
	}
	return undefined;
}

async function resultOf(check: Check, before: readonly Finding[]): Promise<CheckResult> {
	const skipped = skippedForWhatItNeeds(check, before);
	if (skipped !== undefined) {
		return skipped;
	}
	try {
		return await check.run();
	} catch (error) {
		if (isATimeOut(error)) {
			return { status: "fail", detail: messageOf(error), fix: FIX_OF_A_CALL_THAT_TIMED_OUT };
		}
		return {
			status: "fail",
			detail: `The check itself failed: ${messageOf(error)}`,
			fix: "This is a fault of the check, not of the machine. Report it with this line.",
		};
	}
}

export async function runChecks(checks: readonly Check[], before: readonly Finding[] = []): Promise<Finding[]> {
	const findings: Finding[] = [];
	for (const check of checks) {
		const { id, title, required } = check;
		findings.push({ id, title, required, ...(await resultOf(check, [...before, ...findings])) });
	}
	return findings;
}

export const requiredPassed = (findings: readonly Finding[]) =>
	findings.every(({ required, status }) => !required || status === "pass" || status === "warning");
