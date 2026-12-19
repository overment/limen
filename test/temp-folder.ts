import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const TRIES_AGAIN_WHILE_A_PROCESS_THAT_ENDS_STILL_WRITES = { maxRetries: 5, retryDelay: 100 };

export function tempFolderOfATest(
	prefix: string,
	beforeItsRemoval: (folder: string) => void = () => undefined,
): string {
	const folder = mkdtempSync(join(tmpdir(), prefix));
	after(async () => {
		beforeItsRemoval(folder);
		await rm(folder, { recursive: true, force: true, ...TRIES_AGAIN_WHILE_A_PROCESS_THAT_ENDS_STILL_WRITES });
	});
	return folder;
}
