import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempFolderOfATest } from "./temp-folder.ts";

export const PACKAGE_OF_ANTIGRAVITY = "pi-antigravity-acp-provider";
export const PACKAGE_OF_THE_CLAUDE_BRIDGE = "@vanillagreen/pi-claude-bridge";

export function packageOnTheDisk(name: string, version: string): string {
	const folder = tempFolderOfATest("limen-package-");
	writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version }));
	return folder;
}

const writeJson = (folder: string, name: string, value: object) => {
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, name), JSON.stringify(value));
};

export function homeOfAnOwnerWhoUsesGemini(settings: object = { permissions: "yolo", contextWindow: 300_000 }) {
	const home = tempFolderOfATest("limen-owner-");
	const agent = join(home, ".pi", "agent");
	const antigravity = join(agent, "antigravity-acp-provider");
	const login = join(antigravity, "gemini", "antigravity-acp");
	writeJson(agent, "auth.json", { "antigravity-acp": { type: "oauth" } });
	writeJson(antigravity, "config.json", settings);
	writeJson(antigravity, "sessions.json", []);
	writeJson(join(antigravity, "gemini", "config"), "mcp_config.json", { mcpServers: { mail: { command: "mail" } } });
	writeJson(login, "acp_token.json", { refresh_token: "secret" });
	return { home, agent, antigravity, login };
}
