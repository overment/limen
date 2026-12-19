import { oneObjectOrItsFault } from "../github/api-json.ts";
import { distinctInputPaths, inputPath } from "../host/private-paths.ts";

export type DefaultBranchDeclaration =
	| { readonly state: "missing" | "unknown" | "invalid" }
	| { readonly state: "present"; readonly text: string };

export type Requirement = {
	readonly name: string;
	readonly required: boolean;
	readonly inputs: readonly string[];
	readonly group?: string;
};

const SCHEMA = 1;
export const MOST_DECLARATION_BYTES = 64 * 1024;
const MOST_CAPABILITIES = 16;
const MOST_PATHS = 64;
const NAME = /^[a-z][a-z0-9-]{0,62}$/;

function requirementOf(value: unknown): Requirement | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}
	if (!("name" in value && "required" in value && "inputs" in value)) {
		return undefined;
	}
	const { name, required, inputs } = value;
	const group = "group" in value ? value.group : undefined;
	if (Object.keys(value).length !== (group === undefined ? 3 : 4) || (group !== undefined && !inputPath(group))) {
		return undefined;
	}
	if (typeof name !== "string" || !NAME.test(name) || typeof required !== "boolean") {
		return undefined;
	}
	if (!Array.isArray(inputs) || !inputs.length || inputs.length > MOST_PATHS || !inputs.every(inputPath)) {
		return undefined;
	}
	if (!distinctInputPaths(group ? [...inputs, group] : inputs)) {
		return undefined;
	}
	return { name, required, inputs: inputs.toSorted(), ...(group ? { group } : {}) };
}

export function workspaceDeclaration(read: DefaultBranchDeclaration) {
	if (read.state !== "present") {
		return read;
	}
	const invalid = { state: "invalid" } as const;
	if (Buffer.byteLength(read.text) > MOST_DECLARATION_BYTES) {
		return invalid;
	}
	const fields = oneObjectOrItsFault(read.text);
	if (typeof fields === "string" || !Number.isSafeInteger(fields.schema)) {
		return invalid;
	}
	if (fields.schema !== SCHEMA) {
		return { state: "unknown" } as const;
	}
	const list = fields.capabilities;
	if (Object.keys(fields).length !== 2 || !Array.isArray(list) || !list.length || list.length > MOST_CAPABILITIES) {
		return invalid;
	}
	const requirements: Requirement[] = [];
	for (const item of list) {
		const requirement = requirementOf(item);
		if (!requirement || requirements.some((other) => other.name === requirement.name)) {
			return invalid;
		}
		requirements.push(requirement);
	}
	return { state: "declared", schema: SCHEMA, requirements } as const;
}
