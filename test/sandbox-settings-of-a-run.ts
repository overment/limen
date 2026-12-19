import { openRunRecord } from "../extension/record.ts";
import { readSandboxSettings, type SandboxSettings } from "../extension/sandbox-settings.ts";
import { type SandboxChoice, writeSandboxSettings } from "../host/sandbox-choice.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

export function settingsThatTheExtensionReads(
	choice: SandboxChoice,
	platform: string = process.platform,
): SandboxSettings {
	const record = tempFolderOfATest("limen-sandbox-settings-");
	writeSandboxSettings(openRunRecord(record), choice);
	return readSandboxSettings(record, platform);
}
