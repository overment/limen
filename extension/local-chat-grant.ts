import { constants } from "node:fs";
import { isIPv4 } from "node:net";
import { isAbsolute, join } from "node:path";
import { openWithNoLinkOn } from "./open-no-link.ts";

export type LocalChat = {
	readonly address: string;
	readonly serverName: string;
	readonly model: string;
	readonly key: string;
};

export const localChatFileIn = (config: string) => join(config, "local-chat.json");
const OPEN = openWithNoLinkOn(process.platform);
const MOST_BYTES = 4096;
const REPOSITORY = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
const MODEL = /^(?:[a-z0-9][a-z0-9._-]{0,62}\/)?[a-z0-9][a-z0-9._:-]{0,95}$/i;
const BEARER = /^[a-z0-9._~+/-]{16,512}={0,2}$/i;
const TAILNET_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9-]{1,63}\.ts\.net$/;

function tailnetServer(address: string, serverName: string): boolean {
	const second = Number(address.split(".")[1]);
	return (
		isIPv4(address) && address.startsWith("100.") && second >= 64 && second <= 127 && TAILNET_NAME.test(serverName)
	);
}

function grantFor(value: unknown, builderRepository: string): LocalChat | undefined {
	if (!value || typeof value !== "object" || Object.keys(value).length !== 5) {
		return undefined;
	}
	const fields: Record<string, unknown> = { ...value };
	const { repository, model, key, address, serverName } = fields;
	if (
		typeof repository !== "string" ||
		!REPOSITORY.test(repository) ||
		repository.toLowerCase() !== builderRepository.toLowerCase()
	) {
		return undefined;
	}
	if (typeof address !== "string" || typeof serverName !== "string" || !tailnetServer(address, serverName)) {
		return undefined;
	}
	if (
		typeof key !== "string" ||
		!BEARER.test(key) ||
		typeof model !== "string" ||
		!MODEL.test(model) ||
		model.includes(key)
	) {
		return undefined;
	}
	return { address, serverName, model, key };
}

async function ownerFile(path: string): Promise<unknown> {
	const file = await OPEN(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const before = await file.stat();
		const privateFile = before.uid === process.geteuid?.() && [0o400, 0o600].includes(before.mode & 0o7777);
		if (!privateFile || !before.isFile() || before.nlink !== 1 || before.size > MOST_BYTES) {
			return undefined;
		}
		const bytes = Buffer.alloc(MOST_BYTES + 1);
		const { bytesRead } = await file.read(bytes);
		const after = await file.stat();
		if (bytesRead !== before.size || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) {
			return undefined;
		}
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead)));
	} finally {
		await file.close();
	}
}

export async function localChatFor(
	hidden: readonly string[],
	builderRepository: string,
): Promise<LocalChat | undefined> {
	const [config] = hidden;
	if (!config || !isAbsolute(config)) {
		return undefined;
	}
	try {
		return grantFor(await ownerFile(localChatFileIn(config)), builderRepository);
	} catch {
		return undefined;
	}
}
