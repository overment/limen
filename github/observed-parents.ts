import type { Fields } from "./api-json.ts";

function nodeId(value: unknown) {
	if (
		value &&
		typeof value === "object" &&
		"id" in value &&
		typeof value.id === "string" &&
		/^\S{1,128}$/.test(value.id)
	) {
		return value.id;
	}
	return undefined;
}

export function observeIdentity(numbers: Map<string, number | undefined>, node: Fields, number: number) {
	const id = nodeId(node);
	if (id) {
		numbers.set(id, numbers.has(id) || !Number.isSafeInteger(number) || number <= 0 ? undefined : number);
	}
}

export function observedParents(issues: ReadonlyMap<number, Fields>, numbers: ReadonlyMap<string, number | undefined>) {
	const parents = new Map<number, number>();
	for (const [number, issue] of issues) {
		const id = nodeId(issue);
		const parent = numbers.get(nodeId(issue.parent) ?? "");
		if (id && numbers.get(id) === number && parent && parent !== number && issues.has(parent)) {
			parents.set(number, parent);
		}
	}
	return parents;
}
