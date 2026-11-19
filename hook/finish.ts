import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assistantStopReason } from "../src/runtime/stream.ts";

type Text = { readonly type: "text"; readonly text: string };
type SettleEvent = { readonly outcome?: string; readonly entries?: readonly unknown[] };
type StopEvent = { readonly last_assistant_message?: unknown };
type PiApi = {
	registerTool?(tool: {
		readonly name: string;
		readonly label: string;
		readonly description: string;
		readonly parameters: object;
		execute(
			toolCallId: string,
			params: { readonly handoff?: string },
			signal: unknown,
			onUpdate: unknown,
			ctx: { shutdown?(): void },
		): Promise<{ content: Text[]; details: object }>;
	}): void;
	on(event: "agent_before_settle", handler: (event: SettleEvent) => object | undefined): void;
	on(event: "session_stop", handler: (event: StopEvent) => object | undefined): void;
};

/**
 * `finish` for every Limen job, hosted or detached. A detached job resumed from a hosted session keeps the hosted
 * transcript, and the model calls `finish` again; omp mounts it as `xd://finish`. The handoff becomes the job result,
 * and the session ends after this turn.
 *
 * A detached run that ends without `finish` gets one more turn, once, that asks for it. Pi gives that turn from 1.2.0
 * (`agent_before_settle`), omp through `session_stop`. A hosted run ends at each owner message, so it gets none.
 * `session-ended` is the finish receipt: without it a clean end records `failed` (ended without finish), not `done`.
 */
export default function limenFinish(pi: PiApi): void {
	const root = process.env.LIMEN_CONTEXT_ROOT;
	const id = process.env.LIMEN_JOB_ID;
	if (process.env.LIMEN_JOB !== "1" || !root || !id) {
		return;
	}
	const jobDir = join(root, ".limen", "jobs", id);
	if (!existsSync(jobDir)) {
		return;
	}
	// True once `finish` ran or the run was asked for it.
	let settled = false;
	const askFinish = (): string | undefined => {
		if (settled) {
			return;
		}
		settled = true;
		appendFileSync(join(jobDir, "log"), `[limen ${new Date().toISOString()}] asked for finish\n`);
		return "[limen] Call finish now; its handoff is your whole final message.";
	};
	pi.registerTool?.({
		name: "finish",
		label: "Finish",
		description: "End this job. Pass the handoff text; the job is recorded done and the session exits.",
		parameters: {
			type: "object",
			properties: { handoff: { type: "string", description: "Handoff for the coordinator" } },
			required: ["handoff"],
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			settled = true;
			const handoff = typeof params?.handoff === "string" ? params.handoff.trim() : "";
			try {
				if (handoff) {
					writeFileSync(join(jobDir, "result"), `${handoff}\n`);
				}
				writeFileSync(join(jobDir, "session-ended"), `${new Date().toISOString()}\n`);
			} catch {
				// The engine's exit still ends the job; only the handoff text is lost.
			}
			ctx.shutdown?.();
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	});
	if (process.env.LIMEN_HOSTED === "1") {
		return;
	}
	pi.on("agent_before_settle", (event) => {
		const ask = event.outcome === "completed" ? askFinish() : undefined;
		if (!ask) {
			return;
		}
		const entry = { type: "custom_message", customType: "limen-finish-ask", content: ask, display: false };
		return { entries: [...(event.entries ?? []), entry], continue: true };
	});
	pi.on("session_stop", (event) => {
		const ask = assistantStopReason(event.last_assistant_message) ? undefined : askFinish();
		return ask ? { continue: true, additionalContext: ask } : undefined;
	});
}
