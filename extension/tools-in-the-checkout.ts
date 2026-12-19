import type { PiToolFactories, ToolOfPi } from "./pi-tools.ts";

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
): void {
	const tools = [
		factories.createBashToolDefinition(checkout),
		factories.createReadToolDefinition(checkout),
		factories.createWriteToolDefinition(checkout),
		factories.createEditToolDefinition(checkout),
	];
	for (const tool of tools) {
		pi.registerTool(inTheCheckout(tool, checkout));
	}
}
