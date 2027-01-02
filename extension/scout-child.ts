import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MOST_OUTPUT_TOKENS, POOL_PORT, type ScoutAnswer, type ScoutMessage } from "./local-scout-chat.ts";
import type { LocalScoutGrant } from "./local-scout-grant.ts";
import { type RunRecord, SCOUT_AGENT_PREFIX } from "./record.ts";

export type ScoutEvent =
	| { type: "request"; messages: readonly ScoutMessage[] }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string }
	| { type: "execute"; id: string; name: string; args: string }
	| { type: "message_end"; text: string; stopReason: string };
export type ScoutReply = ScoutAnswer | string | undefined;
export type ScoutSession = {
	readonly record: RunRecord;
	readonly grant: LocalScoutGrant;
	readonly question: string;
	readonly pattern: boolean;
	readonly signal: AbortSignal;
	receive(event: ScoutEvent): Promise<ScoutReply>;
};
export type RunScout = (session: ScoutSession) => Promise<boolean>;
const ADAPTER = fileURLToPath(new URL("./scout-provider.ts", import.meta.url));
const CONTEXT_TOKENS = 1_048_576;

function settings(folder: string, grant: LocalScoutGrant) {
	const provider = {
		baseUrl: `https://${grant.serverName}:${POOL_PORT}/v1`,
		api: "limen-scout",
		apiKey: "$LIMEN_SCOUT_KEY",
		models: [{ id: grant.model, contextWindow: CONTEXT_TOKENS, maxTokens: MOST_OUTPUT_TOKENS }],
	};
	const controls = { retry: { enabled: false }, compaction: { enabled: false } };
	const options = { mode: 0o600, flag: "wx" };
	writeFileSync(join(folder, "models.json"), JSON.stringify({ providers: { "limen-scout": provider } }), options);
	writeFileSync(join(folder, "settings.json"), JSON.stringify(controls), options);
}

function launch(script: string, folder: string, session: ScoutSession): Promise<boolean> {
	const argv = [
		script,
		"--mode",
		"json",
		"--no-session",
		"--offline",
		"--no-approve",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--no-builtin-tools",
		"--no-mcp",
		"--no-themes",
		"-e",
		ADAPTER,
		"--provider",
		"limen-scout",
		"--model",
		session.grant.model,
	];
	const child = spawn(process.execPath, argv, {
		cwd: folder,
		env: {
			HOME: folder,
			TMPDIR: folder,
			PATH: "/usr/bin:/bin",
			PI_CODING_AGENT_DIR: folder,
			LIMEN_SCOUT_KEY: session.grant.key,
			LIMEN_SCOUT_PATTERN: session.pattern ? "yes" : "no",
		},
		stdio: ["pipe", "ignore", "ignore", "ipc"],
		serialization: "json",
	});
	return new Promise((resolve) => {
		const stop = () => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
		};
		child.on("error", stop);
		child.stdin?.on("error", stop);
		child.once("close", (code) => {
			session.signal.removeEventListener("abort", stop);
			resolve(code === 0 && !session.signal.aborted);
		});
		child.on("message", (event: ScoutEvent) => {
			session
				.receive(event)
				.then((reply) => {
					if (event.type === "request" || event.type === "execute") {
						if (reply === undefined || !child.connected) {
							stop();
							return;
						}
						child.send(reply);
					}
				})
				.catch(stop);
		});
		session.signal.addEventListener("abort", stop, { once: true });
		child.stdin?.end(session.question);
	});
}

export async function runScout(session: ScoutSession, script = process.argv[1]): Promise<boolean> {
	if (!script || !isAbsolute(script) || session.signal.aborted) {
		return false;
	}
	const folder = mkdtempSync(session.record.path(SCOUT_AGENT_PREFIX));
	try {
		settings(folder, session.grant);
		return await launch(script, folder, session);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}
