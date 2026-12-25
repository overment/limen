import type { PiToolFactories, ToolOfPi } from "./pi-tools.ts";
import { NO_SANDBOX } from "./sandbox-settings.ts";
import { NO_SHELL_TIMEOUTS, type ShellTimeouts, withShellLimits } from "./shell-limits.ts";

type RegistryOfTools = { registerTool(tool: ToolOfPi): void };

function contextInTheCheckout(checkout: string, context: object | undefined): object {
	const eachFieldStillLazy = context ? Object.getOwnPropertyDescriptors(context) : {};
	return Object.defineProperties({}, { ...eachFieldStillLazy, cwd: { value: checkout, enumerable: true } });
}

export function inTheCheckout(tool: ToolOfPi, checkout: string): ToolOfPi {
	return {
		...tool,
		execute: (id, params, signal, update, context) =>
			tool.execute(id, params, signal, update, contextInTheCheckout(checkout, context)),
	};
}

export function registerToolsOfTheEngineInTheCheckout(
	pi: RegistryOfTools,
	factories: PiToolFactories,
	checkout: string,
	timeouts: ShellTimeouts = NO_SHELL_TIMEOUTS,
): void {
	const tools = [
		withShellLimits(factories.createBashToolDefinition(checkout), { sandbox: NO_SANDBOX, ...timeouts }),
		factories.createReadToolDefinition(checkout),
		factories.createWriteToolDefinition(checkout),
		factories.createEditToolDefinition(checkout),
	];
	for (const tool of tools) {
		pi.registerTool(inTheCheckout(tool, checkout));
	}
}
