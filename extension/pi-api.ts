export type ToolResult = { content: { type: "text"; text: string }[]; details: object; terminate?: boolean };
type Part = { readonly type?: string; readonly text?: string };
export type ResultContent = { readonly content?: readonly Part[] };
type Message = { readonly role?: string };
type MessageUpdate = { readonly assistantMessageEvent?: { readonly type?: string; readonly delta?: string } };
export type SettleEvent = { readonly outcome?: string; readonly entries?: readonly unknown[] };
export type ShutdownEvent = { readonly reason?: string };
export type SessionContext = { readonly mode?: string };
export type Tool = {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly parameters: object;
	execute(
		id: string,
		params: Readonly<Record<string, unknown>>,
		signal: unknown,
		update: unknown,
		ctx: { shutdown?(): void },
	): Promise<ToolResult>;
};
export type Events = {
	session_start: () => void;
	session_shutdown: (event: ShutdownEvent, ctx: SessionContext) => void;
	before_agent_start: () => { message: { customType: string; content: string; display: boolean } } | undefined;
	agent_start: () => void;
	agent_settled: () => void;
	tool_execution_start: (event: { readonly toolName?: string }) => void;
	agent_before_settle: (event: SettleEvent) => object | undefined;
	tool_result: (event: ResultContent) => ResultContent | undefined;
	message_start: (event: { readonly message?: Message }) => void;
	message_update: (event: MessageUpdate) => void;
};
export type Pi = {
	registerTool(tool: Tool): void;
	on<K extends keyof Events>(event: K, handler: Events[K]): void;
	appendEntry?(type: string, data: object): void;
};
