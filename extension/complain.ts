import type { Pi } from "./pi-api.ts";
import { COMPLAINT_FILES, inPrivateRecord, type RunRecord, saveOnce } from "./record.ts";

export const MOST_COMPLAINT_BYTES = 512;
const controls = /[\p{Cc}\p{Cf}\p{Cs}\uFFFD]/u;

export function complaintLine(value: unknown): string | undefined {
	if (
		typeof value !== "string" ||
		value.length > MOST_COMPLAINT_BYTES ||
		Buffer.byteLength(value) > MOST_COMPLAINT_BYTES
	) {
		return undefined;
	}
	const line = value.replace(/\s+/gu, " ").trim();
	return line && !controls.test(line) ? line : undefined;
}

export function wireComplaints(pi: Pi, record: RunRecord, open: () => boolean) {
	pi.registerTool({
		name: "complain",
		label: "Report friction",
		description:
			"Optional before finish, even on success: record one sentence about tool, sandbox or workflow friction. Up to three per run, 512 UTF-8 bytes each. No secrets, paths or code. This does not ask the owner or change the task.",
		parameters: {
			type: "object",
			required: ["text"],
			additionalProperties: false,
			properties: { text: { type: "string", minLength: 1, maxLength: MOST_COMPLAINT_BYTES } },
		},
		async execute(_id, params) {
			let text = "Not recorded. Continue the task.";
			try {
				const line = complaintLine(params.text);
				if (open() && line && Object.keys(params).length === 1) {
					const saved = inPrivateRecord(record.dir, (dir) => saveOnce(dir, COMPLAINT_FILES, line));
					if (saved) {
						text = "Recorded locally.";
					}
				}
			} catch {
				text = "Not recorded. Storage unavailable.";
			}
			return { content: [{ type: "text", text }], details: {} };
		},
	});
}
