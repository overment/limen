import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { openWithNoLinkOn } from "./open-no-link.ts";

export type Reference = { readonly id: string; readonly sha256: string };
export type Snapshots = ReadonlyMap<string, Buffer>;

const MOST_REFERENCES = 8;
export const MOST_BYTES_OF_ONE = 32 * 1024;
export const MOST_BYTES_IN_ALL = 64 * 1024;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MOST_SIGNS_OF_AN_ID = 48;
const OPEN = openWithNoLinkOn(process.platform);

export const validId = (id: unknown): id is string =>
	typeof id === "string" && id.length <= MOST_SIGNS_OF_AN_ID && ID.test(id);
export const handleOf = ({ id }: Pick<Reference, "id">) => `/references/${id}.md`;

export function isReferenceHandle(path: string): boolean {
	const id = basename(path, ".md");
	return validId(id) && path === handleOf({ id });
}

export function repeatedKeys(text: string, value: object): boolean {
	const count = (json: string) => json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length;
	return count(text) !== count(JSON.stringify(value));
}

function entryOf(value: unknown, field: string): Reference {
	if (typeof value !== "object" || !value || !("id" in value && "sha256" in value) || Object.keys(value).length !== 2) {
		throw new Error(`each entry of ${field} must hold only id and sha256`);
	}
	const { id, sha256 } = value;
	if (!validId(id)) {
		throw new Error(`${field} needs a lowercase slug id of at most ${MOST_SIGNS_OF_AN_ID} signs`);
	}
	if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
		throw new Error(`${field} needs a sha256 of 64 lowercase hex digits for ${id}`);
	}
	return { id, sha256 };
}

export function referenceList(value: unknown, field = "references"): readonly Reference[] {
	if (!Array.isArray(value) || !value.length || value.length > MOST_REFERENCES) {
		throw new Error(`${field} needs a list of 1 to ${MOST_REFERENCES} entries per repository`);
	}
	const entries = value.map((item) => entryOf(item, field));
	for (const key of ["id", "sha256"] as const) {
		if (new Set(entries.map((entry) => entry[key])).size !== entries.length) {
			throw new Error(`${field} names one ${key} twice`);
		}
	}
	return entries;
}

export function referenceFolderOf(hidden: readonly string[]): string {
	const [configHome] = hidden;
	if (!configHome || !isAbsolute(configHome)) {
		throw new Error("references needs the hidden configuration folder of Limen");
	}
	return join(configHome, "references");
}

async function bytesOf(path: string, limit: number): Promise<Buffer> {
	const file = await OPEN(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const before = await file.stat();
		if (!before.isFile() || before.nlink !== 1) {
			throw new Error("not a single regular file");
		}
		if (!before.size || before.size > limit) {
			throw new Error(`expected nonempty text within the reference budget (${limit} bytes left for this file)`);
		}
		const bytes = Buffer.alloc(before.size + 1);
		const { bytesRead } = await file.read(bytes);
		const after = await file.stat();
		if (bytesRead !== before.size || after.ctimeMs !== before.ctimeMs || after.nlink !== 1) {
			throw new Error("changed during the read");
		}
		return bytes.subarray(0, bytesRead);
	} finally {
		await file.close();
	}
}

async function checkedBytes(path: string, sha256: string, remaining: number): Promise<Buffer> {
	const bytes = await bytesOf(path, Math.min(remaining, MOST_BYTES_OF_ONE));
	if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
		throw new Error("sha256 mismatch");
	}
	if (!isUtf8(bytes) || bytes.includes(0)) {
		throw new Error("expected UTF-8 text without NUL");
	}
	return bytes;
}

export async function snapshotsOf(
	hidden: readonly string[],
	entries: readonly Reference[],
	format: "md" | "json" = "md",
): Promise<Snapshots> {
	const folder = referenceFolderOf(hidden);
	const snapshots = new Map<string, Buffer>();
	let remaining = MOST_BYTES_IN_ALL;
	for (const entry of referenceList(entries, format === "md" ? "references" : "knowledge")) {
		const path = join(folder, `${entry.sha256}.${format}`);
		try {
			const bytes = await checkedBytes(path, entry.sha256, remaining);
			remaining -= bytes.length;
			snapshots.set(format === "md" ? handleOf(entry) : entry.id, bytes);
		} catch (error) {
			const reason = error instanceof Error ? error.message : "read failed";
			const subject = format === "md" ? "Reference" : "Knowledge source";
			throw new Error(`${subject} ${entry.id}: ${reason.replaceAll(path, "the source file")}`);
		}
	}
	return snapshots;
}
