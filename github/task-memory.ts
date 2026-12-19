import { oneObjectOrItsFault } from "./api-json.ts";
import { LONGEST_PUBLISHED_TEXT } from "./documents.ts";
import { endsInsideFence } from "./inert-text.ts";
import { IN_PLACE_OF_A_SECRET, withoutSecrets } from "./without-secrets.ts";

const PREFIX = "```limen-memory-";
export const TASK_MEMORY_FENCE = `${PREFIX}v1`;
const MOST_BYTES = 2048;
const TEXT_LISTS = [
	"decisions",
	"confirmed_facts",
	"failed_approaches",
	"remaining_work",
	"unresolved_findings",
	"verification_evidence",
	"environment_requirements",
];

function entry(value: unknown) {
	return (
		typeof value === "string" &&
		value.trim() !== "" &&
		Buffer.byteLength(value) <= 320 &&
		!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>`]/u.test(value) &&
		withoutSecrets(value) === value
	);
}

const issueNumber = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const list = (value: unknown, valid: (item: unknown) => boolean) =>
	Array.isArray(value) && value.length <= 4 && value.every(valid);

function validMemory(json: string) {
	if (Buffer.byteLength(json) > MOST_BYTES || json.includes(IN_PLACE_OF_A_SECRET) || withoutSecrets(json) !== json) {
		return false;
	}
	const data = oneObjectOrItsFault(json);
	return (
		typeof data !== "string" &&
		Object.keys(data).length === TEXT_LISTS.length + 2 &&
		entry(data.objective) &&
		list(data.related_issues, issueNumber) &&
		TEXT_LISTS.every((key) => list(data[key], entry)) &&
		JSON.stringify(data) === json
	);
}

function taskMemoryIn(text: string) {
	const [report, rest] = text.split(`\n\n${TASK_MEMORY_FENCE}\n`);
	if (!report?.trim() || !rest || text.indexOf(PREFIX) !== text.lastIndexOf(PREFIX)) {
		return undefined;
	}
	const [json, close, extra] = rest.split("\n");
	if (!json || close !== "```" || extra !== undefined || !validMemory(json) || endsInsideFence(report)) {
		return undefined;
	}
	return { report, footer: `${TASK_MEMORY_FENCE}\n${rest}` };
}

export function taskMemoryOfEnd(text: string, mark: string) {
	const border = `\n\n${mark}\n\n`;
	const index = text.indexOf(border);
	if (index < 0 || !text.startsWith(PREFIX, index + border.length)) {
		return { report: text };
	}
	return { report: text.slice(0, index), footer: taskMemoryIn(text)?.footer };
}

export function taskMemoryOfSummary(summary: string) {
	if (!summary.includes(TASK_MEMORY_FENCE)) {
		return undefined;
	}
	const text = withoutSecrets(summary).trim();
	return [...text].length <= LONGEST_PUBLISHED_TEXT ? taskMemoryIn(text) : undefined;
}
