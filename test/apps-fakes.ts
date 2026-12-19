import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import type { SecretStore } from "../apps/file-store.ts";

export type MemoryStore = SecretStore & { readonly secrets: Map<string, string> };

export function memoryStore(name = "the key folder ~/.config/limen/keys"): MemoryStore {
	const secrets = new Map<string, string>();
	return {
		name,
		secrets,
		put(name, secret) {
			secrets.set(name, secret);
		},
		get(name) {
			const secret = secrets.get(name);
			if (secret === undefined) {
				throw new Error(`No secret ${name}.`);
			}
			return secret;
		},
	};
}

export type TestKey = { readonly privateKeyPem: string; readonly publicKeyPem: string; readonly marker: string };

export function testKey(modulusLength = 2048): TestKey {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", {
		modulusLength,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const lineInTheMiddleOfTheKey = privateKey.split("\n")[5] ?? "";
	return { privateKeyPem: privateKey, publicKeyPem: publicKey, marker: lineInTheMiddleOfTheKey.slice(0, 40) };
}

export function errorOf(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return assert.fail("the action did not throw");
}

export async function writtenDuring(action: () => Promise<unknown>): Promise<string> {
	const chunks: string[] = [];
	const originalOut = process.stdout.write.bind(process.stdout);
	const originalErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = (chunk: string | Uint8Array) => {
		chunks.push(String(chunk));
		return originalOut(chunk);
	};
	process.stderr.write = (chunk: string | Uint8Array) => {
		chunks.push(String(chunk));
		return originalErr(chunk);
	};
	try {
		await action().catch((error: unknown) => {
			chunks.push(error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error));
		});
	} finally {
		process.stdout.write = originalOut;
		process.stderr.write = originalErr;
	}
	return chunks.join("");
}
