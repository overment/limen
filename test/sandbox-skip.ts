import { INSIDE_THE_SANDBOX_VARIABLE } from "../extension/sandbox-plan.ts";
import { PLATFORM_OF_EACH_SANDBOX } from "../extension/sandbox-settings.ts";

export type TestOptions = { readonly skip?: string | boolean; readonly timeout?: number };

const SANDBOXES_OF_A_COMMAND = Object.keys(PLATFORM_OF_EACH_SANDBOX);

export const insideTheSandboxOfARun = (environment: Readonly<Record<string, string | undefined>>) =>
	SANDBOXES_OF_A_COMMAND.includes(environment[INSIDE_THE_SANDBOX_VARIABLE] ?? "");

export const skipMessageOf = (reason: string) => `inside the sandbox of a run: ${reason}`;

export function skippedInsideTheSandbox(reason: string, options: TestOptions = {}): TestOptions {
	return insideTheSandboxOfARun(process.env) ? { ...options, skip: skipMessageOf(reason) } : options;
}
