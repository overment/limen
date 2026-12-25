import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";

const API = "https://api.meshy.ai/openapi/v2";
const MAX_TASK_WITH_IMAGE = 12 * 1024 * 1024;
const MAX_ASSET = 64 * 1024 * 1024;
const STATUSES = ["PENDING", "IN_PROGRESS", "SUCCEEDED", "FAILED", "CANCELED"];
const TASKS = ["text-to-3d", "image-to-3d", "rig", "animate", "text-to-motion"];

type Reply = Pick<IncomingMessage, "statusCode" | "headers"> & AsyncIterable<Uint8Array> & { destroy(): void };
type Send = (
	url: string,
	options: RequestOptions,
	receive: (reply: Reply) => void,
) => {
	once(event: "error", handler: (error: Error) => void): void;
	setHeader(name: string, value: string): void;
	end(body?: string): void;
};

export type MeshyCall = {
	readonly key: string;
	readonly request: Send;
	readonly signal: AbortSignal;
};

export function taskId(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

async function bounded(response: Reply, limit: number, creating: boolean) {
	const accepted = response.statusCode === 200 || (creating && response.statusCode === 202);
	if (!accepted || response.headers["content-encoding"] || Number(response.headers["content-length"]) > limit) {
		response.destroy();
		throw Error("No usable Meshy response.");
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of response) {
		total += chunk.length;
		if (total > limit) {
			throw Error("Meshy response too large.");
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, total);
}

function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};
}

type Target = { endpoint: string; body?: object | undefined } | { asset: string };

function send({ key, request, signal }: MeshyCall, target: Target): Promise<Buffer> {
	signal.throwIfAborted();
	const asset = "asset" in target;
	const url = asset ? target.asset : `${API}/${target.endpoint}`;
	const body = !asset && target.body ? JSON.stringify(target.body) : undefined;
	if (url.includes(key) || body?.includes(key)) {
		throw Error("Invalid Meshy request.");
	}
	const options = { method: body ? "POST" : "GET", agent: false, rejectUnauthorized: true, signal } as const;
	return new Promise((resolve, reject) => {
		const outgoing = request(url, options, (response) => {
			resolve(bounded(response, asset ? MAX_ASSET : MAX_TASK_WITH_IMAGE, body !== undefined));
		});
		outgoing.once("error", reject);
		if (!asset) {
			outgoing.setHeader("Authorization", `Bearer ${key}`);
		}
		if (body) {
			outgoing.setHeader("Content-Type", "application/json");
			outgoing.setHeader("Content-Length", String(Buffer.byteLength(body)));
		}
		outgoing.end(body);
	});
}

async function api(call: MeshyCall, endpoint: string, body?: object) {
	const bytes = await send(call, { endpoint, body });
	return fields(JSON.parse(bytes.toString("utf8")));
}

export const CREATIONS = ["text-to-3d", "image-to-3d", "rigging", "animations", "text-to-motion"] as const;

export async function createTask(call: MeshyCall, type: (typeof CREATIONS)[number], body: object) {
	const { id } = await api(call, type, body);
	if (!taskId(id) || id.includes(call.key)) {
		throw Error("No verified Meshy task ID.");
	}
	return id;
}

function assetLinks(output: unknown) {
	const files = new Map<string, string>();
	const result = fields(output);
	const models = fields(result.model_urls);
	const basic = fields(result.basic_animations);
	function add(name: string, link: unknown) {
		if (typeof link !== "string" || !link.startsWith("https://assets.meshy.ai/")) {
			return;
		}
		const url = URL.parse(link);
		if (url?.origin === "https://assets.meshy.ai" && !url.hash && url.searchParams.get("Signature")) {
			files.set(name, link);
		}
	}
	for (const format of ["glb", "fbx"]) {
		add(`model.${format}`, models[format]);
		add(`rig.${format}`, result[`rigged_character_${format}_url`]);
		add(`animation.${format}`, result[`animation_${format}_url`]);
		add(`walking.${format}`, basic[`walking_${format}_url`]);
		add(`running.${format}`, basic[`running_${format}_url`]);
	}
	if (result.motion_format === "bvh" || result.motion_format === "fbx") {
		add(`motion.${result.motion_format}`, result.motion_url);
	}
	return files;
}

async function readTask(call: MeshyCall, id: string) {
	if (!taskId(id)) {
		throw Error("Invalid Meshy task ID.");
	}
	const task = await api(call, `tasks/${id}`);
	const { type, status, progress } = task;
	if (
		task.id !== id ||
		typeof type !== "string" ||
		!TASKS.includes(type) ||
		typeof status !== "string" ||
		!STATUSES.includes(status)
	) {
		throw Error("No verified Meshy task.");
	}
	const files = assetLinks(status === "SUCCEEDED" ? task.output : undefined);
	const percent = typeof progress === "number" && Number.isInteger(progress) && progress >= 0 && progress <= 100;
	return { status, progress: percent ? progress : undefined, files };
}

export async function taskStatus(call: MeshyCall, id: string) {
	const { status, progress, files } = await readTask(call, id);
	return JSON.stringify({ status, progress, files: [...files.keys()] });
}

export async function downloadAsset(call: MeshyCall, id: string, file: string) {
	const { files } = await readTask(call, id);
	const asset = files.get(file);
	if (!asset) {
		return undefined;
	}
	const bytes = await send(call, { asset });
	call.signal.throwIfAborted();
	if (!bytes.length || bytes.includes(call.key)) {
		throw Error("No usable Meshy asset.");
	}
	return bytes;
}
