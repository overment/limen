const MOST_TEXT_CHARS = 16_000;
const MOST_TOTAL_CHARS = 400_000;
const MOST_ITEMS = 64;
const MOST_KEYS = 48;
const MOST_DEPTH = 6;
const TRUNCATED = "\n...[truncated]";
const PRIVATE_TOOLS = ["complain", "knowledge_list", "knowledge_read", "knowledge_search"];
export const privateTool = (name: unknown): name is string => typeof name === "string" && PRIVATE_TOOLS.includes(name);

export type TextBudget = { budget: number; clipped?: true };
export type TraceMessage = {
	readonly role: "system" | "user" | "tool";
	readonly content: unknown;
	readonly name?: string;
	readonly toolCallId?: string;
	readonly isError?: boolean;
};
export type ToolTrace = {
	readonly id?: string;
	readonly name: string;
	readonly start: number;
	readonly end: number;
	readonly isError: boolean;
	readonly input?: unknown;
	readonly output?: unknown;
};

export const createBudget = (): TextBudget => ({ budget: MOST_TOTAL_CHARS });

export const fields = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
export const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function takeText(state: TextBudget, text: string): string {
	if (state.budget <= 0) {
		state.clipped = true;
		return TRUNCATED.trim();
	}
	const limit = Math.min(MOST_TEXT_CHARS, state.budget);
	if (text.length <= limit) {
		state.budget -= text.length;
		return text;
	}
	state.clipped = true;
	state.budget = Math.max(0, state.budget - limit);
	return `${text.slice(0, limit)}${TRUNCATED}`;
}

function boundValue(state: TextBudget, value: unknown, depth = 0): unknown {
	if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
		return value;
	}
	if (typeof value === "string") {
		return takeText(state, value);
	}
	if (depth >= MOST_DEPTH) {
		state.clipped = true;
		return "[max depth]";
	}
	if (Array.isArray(value)) {
		if (value.length > MOST_ITEMS) {
			state.clipped = true;
		}
		return value.slice(0, MOST_ITEMS).map((item) => boundValue(state, item, depth + 1));
	}
	if (!fields(value)) {
		return undefined;
	}
	if (value.type === "toolCall" && privateTool(value.name)) {
		return { type: "toolCall", name: value.name };
	}
	if (Object.keys(value).length > MOST_KEYS) {
		state.clipped = true;
	}
	return Object.fromEntries(
		Object.entries(value)
			.slice(0, MOST_KEYS)
			.map(([key, item]) => [key, boundValue(state, item, depth + 1)]),
	);
}

export function toolInput(state: TextBudget, name: unknown, args: unknown) {
	return privateTool(name) ? undefined : boundValue(state, args);
}

export function toolPayload(
	state: TextBudget,
	event: Record<string, unknown>,
	started?: { name: string; input?: unknown },
) {
	const { toolName, result } = event;
	const hidden = [toolName, started?.name].find(privateTool);
	if (hidden) {
		return { name: hidden };
	}
	const output = fields(result) && result.content !== undefined ? result.content : result;
	return {
		name: nonBlank(toolName) ? toolName.slice(0, 128) : (started?.name ?? "tool"),
		...(started?.input !== undefined ? { input: started.input } : {}),
		...(output !== undefined ? { output: extractContent(state, output) } : {}),
	};
}

function extractBlock(state: TextBudget, block: unknown): unknown {
	if (!fields(block)) {
		return boundValue(state, block);
	}
	if (block.type === "text" && typeof block.text === "string") {
		return { type: "text", text: takeText(state, block.text) };
	}
	if (block.type === "thinking" && typeof block.thinking === "string") {
		return { type: "thinking", thinking: takeText(state, block.thinking) };
	}
	if (block.type === "toolCall") {
		const args = toolInput(state, block.name, block.arguments !== undefined ? block.arguments : block.args);
		return {
			type: "toolCall",
			...(typeof block.id === "string" ? { id: block.id } : {}),
			...(typeof block.name === "string" ? { name: block.name } : {}),
			...(args !== undefined ? { arguments: args } : {}),
		};
	}
	if (block.type === "image") {
		return { type: "image", ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}) };
	}
	return boundValue(state, block);
}

export function extractContent(state: TextBudget, content: unknown): unknown {
	if (content === undefined) {
		return undefined;
	}
	if (typeof content === "string") {
		return takeText(state, content);
	}
	if (Array.isArray(content) && content.length > MOST_ITEMS) {
		state.clipped = true;
	}
	return Array.isArray(content)
		? content.slice(0, MOST_ITEMS).map((block) => extractBlock(state, block))
		: boundValue(state, content);
}

export function systemContentOf(state: TextBudget, message: Record<string, unknown>): unknown {
	if (nonBlank(message.content) || Array.isArray(message.content)) {
		return extractContent(state, message.content);
	}
	if (!fields(message.sections)) {
		return undefined;
	}
	const parts = Object.values(message.sections).filter(nonBlank);
	return parts.length > 0 ? takeText(state, parts.join("\n\n")) : undefined;
}

export function promptTextOf(content: unknown): string | undefined {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return undefined;
	}
	const parts = content.flatMap((block) => (fields(block) && typeof block.text === "string" ? [block.text] : []));
	return parts.length > 0 ? parts.join("\n") : undefined;
}
