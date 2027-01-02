import { fileURLToPath } from "node:url";
import type { ScoutMessage } from "../extension/local-scout-chat.ts";
import type { ScoutEvent, ScoutReply, ScoutSession } from "../extension/scout-child.ts";
import { SCOUT_PROMPT } from "../extension/scout-provider.ts";

export async function simulatedPi({ question, receive }: Pick<ScoutSession, "question" | "receive">) {
	const messages: ScoutMessage[] = [
		{ role: "system", content: SCOUT_PROMPT },
		{ role: "user", content: question },
	];
	for (;;) {
		const answer = await receive({ type: "request", messages });
		if (!answer || typeof answer === "string") {
			return false;
		}
		const { calls, text, finish } = answer;
		if (!calls.length) {
			await receive({ type: "message_end", stopReason: finish === "length" ? "length" : "stop", text });
			return true;
		}
		const tool_calls = calls.map(({ id, ...called }) => ({ id, type: "function" as const, function: called }));
		messages.push({ role: "assistant", content: text, tool_calls });
		for (const { id, name, arguments: args } of calls) {
			await receive({ type: "tool_execution_start", toolCallId: id, toolName: name });
			const content = await receive({ type: "execute", id, name, args });
			if (typeof content !== "string") {
				return false;
			}
			messages.push({ role: "tool", content, tool_call_id: id });
		}
	}
}

export const simulatedCLI = fileURLToPath(import.meta.url);

function receive(event: ScoutEvent): Promise<ScoutReply> {
	return new Promise((resolve) => {
		if (event.type === "request" || event.type === "execute") {
			process.once("message", resolve);
		} else {
			resolve(undefined);
		}
		process.send?.(event);
	});
}

if (process.argv[1] === simulatedCLI) {
	let question = "";
	for await (const chunk of process.stdin.setEncoding("utf8")) {
		question += chunk;
	}
	process.exitCode = (await simulatedPi({ question, receive })) ? 0 : 1;
}
