import { request as https } from "node:https";
import { CREATIONS, createTask, downloadAsset, type MeshyCall, taskId, taskStatus } from "./meshy-api.ts";
import { checkoutPath, meshyImage, saveMeshyFile } from "./meshy-files.ts";
import { meshyGrant } from "./meshy-grant.ts";
import type { RunOptions } from "./options.ts";
import type { Tool, ToolResult } from "./pi-api.ts";

type Params = Readonly<Record<string, unknown>>;
type Machine = { readonly data: string; readonly code: string; readonly request: MeshyCall["request"] };
type Operation = {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly properties: object;
	readonly required: readonly string[];
	readonly limit: number;
	readonly run: (call: MeshyCall, params: Params, code: string) => Promise<string>;
};

const result = (text: string): ToolResult => ({ content: [{ type: "text", text }], details: {} });
const invalid = "Invalid Meshy arguments or checkout file. Check the tool description.";
const unavailable = "No verified Meshy result. Approval, files, time or the provider prevented this request.";
const idField = { type: "string", pattern: "^[a-zA-Z0-9_-]{1,128}$" };
const model = {
	texture_model: "meshy-7",
	should_remesh: true,
	target_polycount: 30000,
	target_formats: ["glb", "fbx"],
};

function only(params: Params, ...fields: string[]) {
	return Object.keys(params).length === fields.length && fields.every((field) => Object.hasOwn(params, field));
}

function validPrompt(text: unknown) {
	return typeof text === "string" && text.trim().length > 0 && text.length <= 400 && text.isWellFormed();
}

function animation(params: Params) {
	const { rig_task_id, motion_task_id, action_id } = params;
	if (!taskId(rig_task_id)) {
		return undefined;
	}
	if (only(params, "type", "rig_task_id", "motion_task_id") && taskId(motion_task_id)) {
		return { rig_task_id, motion_task_id };
	}
	if (
		only(params, "type", "rig_task_id", "action_id") &&
		typeof action_id === "number" &&
		Number.isSafeInteger(action_id) &&
		action_id >= 0
	) {
		return { rig_task_id, action_id };
	}
}

async function generate(call: MeshyCall, params: Params, code: string) {
	const { type, prompt, duration, input_task_id } = params;
	switch (type) {
		case "text-to-3d":
			if (only(params, "type", "prompt") && validPrompt(prompt)) {
				return createTask(call, type, { prompt, ...model });
			}
			break;
		case "image-to-3d":
			if (only(params, "type", "image")) {
				const image_url = await meshyImage(code, params.image);
				if (image_url) {
					return createTask(call, type, { image_url, ...model });
				}
			}
			break;
		case "text-to-motion":
			if (
				only(params, "type", "prompt", "duration") &&
				validPrompt(prompt) &&
				typeof duration === "number" &&
				duration >= 2 &&
				duration <= 10 &&
				Number.isInteger(duration * 2)
			) {
				return createTask(call, type, { prompt, duration, mode: "swift" });
			}
			break;
		case "rigging":
			if (only(params, "type", "input_task_id") && taskId(input_task_id)) {
				return createTask(call, type, { input_task_id });
			}
			break;
		case "animations": {
			const body = animation(params);
			return body ? createTask(call, type, body) : invalid;
		}
	}
	return invalid;
}

const operations: Operation[] = [
	{
		name: "meshy_generate",
		label: "Start a paid Meshy task",
		description:
			"Start one paid task; returns its ID. Send only authorized prompts and images. No URLs. text-to-3d: prompt. image-to-3d: image (relative PNG/JPEG path, 8 MiB max). rigging: input_task_id of a finished model. text-to-motion: prompt and duration (Swift, 2–10 seconds in 0.5 steps). animations: rig_task_id and either action_id or motion_task_id. Poll meshy_status; do not retry an uncertain creation.",
		properties: {
			type: { type: "string", enum: CREATIONS },
			prompt: { type: "string", minLength: 1, maxLength: 400 },
			image: { type: "string" },
			duration: { type: "number", minimum: 2, maximum: 10, multipleOf: 0.5 },
			input_task_id: idField,
			rig_task_id: idField,
			motion_task_id: idField,
			action_id: { type: "integer", minimum: 0 },
		},
		required: ["type"],
		limit: 6,
		run: generate,
	},
	{
		name: "meshy_status",
		label: "Check Meshy task",
		description: "Read one task by ID. Space polls by at least 10 seconds. SUCCEEDED lists available filenames.",
		properties: { id: idField },
		required: ["id"],
		limit: 120,
		async run(call, params) {
			if (!only(params, "id") || !taskId(params.id)) {
				return invalid;
			}
			return taskStatus(call, params.id);
		},
	},
	{
		name: "meshy_download",
		label: "Save Meshy asset",
		description:
			"Save one file named by meshy_status in an existing checkout folder (relative, no links, no overwrite, 64 MiB max). Treat files as untrusted.",
		properties: { id: idField, file: { type: "string" }, folder: { type: "string" } },
		required: ["id", "file", "folder"],
		limit: 24,
		async run(call, params, code) {
			const { id, file, folder } = params;
			if (
				!only(params, "id", "file", "folder") ||
				!taskId(id) ||
				typeof file !== "string" ||
				typeof folder !== "string"
			) {
				return invalid;
			}
			const path = checkoutPath(code, `${folder}/${file}`);
			const bytes = await downloadAsset(call, id, file);
			if (!bytes) {
				return "No such downloadable file. Check meshy_status for this task.";
			}
			await saveMeshyFile(path, bytes);
			return `Saved ${file} in the requested folder.`;
		},
	},
];

function meshyTool({ name, label, description, properties, required, limit, run }: Operation, machine: Machine): Tool {
	let remaining = limit;
	let busy = false;
	return {
		name,
		label,
		description: `${description} ${limit} attempts per run.`,
		parameters: { type: "object", properties, required, additionalProperties: false },
		async execute(_id, params, caller) {
			if (!remaining) {
				return result(`${name} limit reached (${limit} attempts per run).`);
			}
			if (busy) {
				return result("Another call to this Meshy tool is in progress.");
			}
			busy = true;
			try {
				const grant = await meshyGrant(machine.data);
				if (typeof grant === "string") {
					return result("Meshy approval unavailable.");
				}
				const timeout = AbortSignal.timeout(30_000);
				const signal = caller instanceof AbortSignal ? AbortSignal.any([caller, timeout]) : timeout;
				signal.throwIfAborted();
				remaining--;
				const text = await run({ ...grant, request: machine.request, signal }, params, machine.code);
				return result(text.includes(grant.key) ? unavailable : text);
			} catch {
				return result(unavailable);
			} finally {
				busy = false;
			}
		},
	};
}

export async function meshyTools(
	options: Pick<RunOptions, "sandbox" | "attended">,
	code: string,
	request: MeshyCall["request"] = https,
): Promise<Tool[]> {
	const data = options.sandbox?.hidden[1];
	if (
		options.attended ||
		options.sandbox?.name !== "sandbox-exec" ||
		!data ||
		typeof (await meshyGrant(data)) === "string"
	) {
		return [];
	}
	return operations.map((operation) => meshyTool(operation, { data, code, request }));
}
