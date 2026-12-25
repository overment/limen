import type { Pi } from "./pi-api.ts";

export const TOOL_CALL_OUTSIDE_PI = "limen-tool-call-outside-pi";
const LINE_OF_THE_ANTIGRAVITY_PROVIDER_FOR_A_TOOL_CALL =
	/^\n\[Antigravity tool: (?<title>.+?)(?: — (?<status>[a-z_]+))?\]\n$/su;
const TITLE_OF_A_TOOL_OF_PI = /^pi-bridge_pi_[\w-]+$/;

export function titleOfAToolCallOutsidePi(thinking: string): string | undefined {
	const title = LINE_OF_THE_ANTIGRAVITY_PROVIDER_FOR_A_TOOL_CALL.exec(thinking)?.groups?.title;
	return title === undefined || TITLE_OF_A_TOOL_OF_PI.test(title) ? undefined : title;
}

export function showToolCallsOutsidePi(pi: Pi, seen: () => void): void {
	pi.on("message_update", ({ assistantMessageEvent }) => {
		const { type, delta } = assistantMessageEvent ?? {};
		const title = type === "thinking_delta" && delta !== undefined ? titleOfAToolCallOutsidePi(delta) : undefined;
		if (title !== undefined) {
			seen();
			pi.appendEntry?.(TOOL_CALL_OUTSIDE_PI, { type: "toolCall", name: "antigravity", arguments: { title } });
		}
	});
}
