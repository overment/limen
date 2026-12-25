import type { ToolOfPi } from "./pi-tools.ts";
import type { SandboxName } from "./sandbox-settings.ts";

export type ShellTimeouts = {
	readonly defaultTimeoutSeconds: number | undefined;
	readonly mostTimeoutSeconds?: number | undefined;
};
export const NO_SHELL_TIMEOUTS: ShellTimeouts = { defaultTimeoutSeconds: undefined };
export type ShellLimits = ShellTimeouts & { readonly sandbox: SandboxName };

export const SHELL_TIMEOUT_VARIABLE = "LIMEN_SHELL_TIMEOUT_SECONDS";
export const SHELL_MOST_TIMEOUT_VARIABLE = "LIMEN_SHELL_MOST_TIMEOUT_SECONDS";
const RUN_LIMITS_STAY = "A larger timeout does not extend the time limits of the run.";
const LONGER_WORK_IN_THE_BACKGROUND =
	"Run longer work in the background with its output in a file, and read that file with later commands.";
const LONGER_WORK_IN_A_JOB = "Run longer work with the `job` tool.";
const LONGER_WORK_THAN_THE_PROVIDER_ALLOWS: Readonly<Record<SandboxName, string>> = {
	"sandbox-exec": LONGER_WORK_IN_A_JOB,
	bwrap: LONGER_WORK_IN_A_JOB,
	none: LONGER_WORK_IN_THE_BACKGROUND,
};
const WHAT_WORKS_IN_EACH_SANDBOX: Readonly<Record<SandboxName, string>> = {
	"sandbox-exec":
		" `nohup` does not work here, and no later command can see or stop a process that this one leaves behind." +
		" Start background work with the `job` tool." +
		" A here-document works only while the current folder is writable, as the checkout and $TMPDIR are: `cd` there first.",
	bwrap:
		" `nohup` does not work here, and each background process ends with its command. Start background work with the `job` tool.",
	none: "",
};

function secondsIn(environment: NodeJS.ProcessEnv, name: string): number | undefined {
	const value = environment[name];
	if (!value) {
		return undefined;
	}
	const seconds = Number(value);
	if (!Number.isFinite(seconds) || seconds <= 0) {
		throw new Error(`${name} must be a number of seconds above 0, and it is ${value}.`);
	}
	return seconds;
}

export const shellTimeoutsFrom = (environment: NodeJS.ProcessEnv): ShellTimeouts => ({
	defaultTimeoutSeconds: secondsIn(environment, SHELL_TIMEOUT_VARIABLE),
	mostTimeoutSeconds: secondsIn(environment, SHELL_MOST_TIMEOUT_VARIABLE),
});

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

function copyWith(source: object, name: string, value: unknown): object {
	const changed = { value, enumerable: true, configurable: true, writable: true };
	const eachHiddenMarkOfTheSchemaToo = Object.getOwnPropertyDescriptors(source);
	return Object.create(Object.getPrototypeOf(source), { ...eachHiddenMarkOfTheSchemaToo, [name]: changed });
}

function withTheTimeoutDescribed(parameters: object, description: string): object {
	const properties: unknown = Reflect.get(parameters, "properties");
	const timeout: unknown = isObject(properties) ? Reflect.get(properties, "timeout") : undefined;
	if (!isObject(properties) || !isObject(timeout)) {
		return parameters;
	}
	const described = copyWith(timeout, "description", description);
	return copyWith(parameters, "properties", copyWith(properties, "timeout", described));
}

function limitThatStoppedIt(timeout: unknown, limits: ShellLimits): string {
	const { sandbox, defaultTimeoutSeconds, mostTimeoutSeconds } = limits;
	if (timeout === mostTimeoutSeconds) {
		const most = `The provider of this model allows no command longer than ${mostTimeoutSeconds} seconds, and no \`timeout\` changes that.`;
		return `${most} ${LONGER_WORK_THAN_THE_PROVIDER_ALLOWS[sandbox]}`;
	}
	const limit =
		timeout === defaultTimeoutSeconds
			? `The shell stops a command after ${defaultTimeoutSeconds} seconds when the call names no larger \`timeout\`.`
			: "The `timeout` of this call stopped it.";
	return `${limit} For more time, run it again with a larger \`timeout\`, in seconds. ${RUN_LIMITS_STAY}`;
}

function explained(error: unknown, timeout: unknown, limits: ShellLimits): unknown {
	const lastLineOfTheEngine = error instanceof Error ? error.message.split("\n").at(-1) : undefined;
	if (!(error instanceof Error) || !lastLineOfTheEngine?.startsWith(`Command timed out after ${timeout} seconds`)) {
		return error;
	}
	return new Error(`${error.message}\n${limitThatStoppedIt(timeout, limits)}`, { cause: error });
}

function wordsOf({ sandbox, defaultTimeoutSeconds, mostTimeoutSeconds }: ShellLimits) {
	if (mostTimeoutSeconds !== undefined) {
		const most = `Each command stops after at most ${mostTimeoutSeconds} seconds, also with a larger \`timeout\`.`;
		return {
			rule: `${most} ${LONGER_WORK_THAN_THE_PROVIDER_ALLOWS[sandbox]}`,
			ofTheParameter: `${mostTimeoutSeconds} at most and when not given`,
		};
	}
	if (defaultTimeoutSeconds === undefined) {
		return {
			rule: `A command with no \`timeout\` has no time limit of its own. ${RUN_LIMITS_STAY}`,
			ofTheParameter: "no default timeout",
		};
	}
	const stops = `A command with no \`timeout\` stops after ${defaultTimeoutSeconds} seconds: name a larger one for longer work.`;
	return { rule: `${stops} ${RUN_LIMITS_STAY}`, ofTheParameter: `${defaultTimeoutSeconds} when not given` };
}

function timeoutOf(params: unknown, { defaultTimeoutSeconds, mostTimeoutSeconds }: ShellTimeouts): unknown {
	const named: unknown = isObject(params) ? Reflect.get(params, "timeout") : undefined;
	const timeout = named ?? defaultTimeoutSeconds ?? mostTimeoutSeconds;
	const tooLong = typeof timeout === "number" && mostTimeoutSeconds !== undefined && timeout > mostTimeoutSeconds;
	return tooLong ? mostTimeoutSeconds : timeout;
}

export function withShellLimits(tool: ToolOfPi, limits: ShellLimits): ToolOfPi {
	const { rule, ofTheParameter } = wordsOf(limits);
	return {
		...tool,
		description: `${tool.description ?? ""} ${rule}${WHAT_WORKS_IN_EACH_SANDBOX[limits.sandbox]}`.trim(),
		...(tool.parameters
			? { parameters: withTheTimeoutDescribed(tool.parameters, `Timeout in seconds (optional, ${ofTheParameter})`) }
			: {}),
		execute: async (id, params, signal, update, context) => {
			const timeout = timeoutOf(params, limits);
			const call = isObject(params) && timeout !== undefined ? { ...params, timeout } : params;
			try {
				return await tool.execute(id, call, signal, update, context);
			} catch (error) {
				throw explained(error, timeout, limits);
			}
		},
	};
}
