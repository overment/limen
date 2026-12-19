import { ROLES, type Role } from "../extension/roles.ts";

export type Origin = {
	readonly run: string;
	readonly machine: string;
	readonly sandbox: string;
	readonly role: Role;
	readonly model: string;
};

export const ORIGIN_RUN_OF_THE_LOOP = "loop";
const BETWEEN_FACTS = " · ";
const LINE_START = "Run ";

function factsThatFitOneLine(origin: Origin): Origin {
	for (const [name, value] of Object.entries(origin)) {
		if (!value.trim() || value.includes("\n") || value.includes(BETWEEN_FACTS.trim())) {
			throw new Error(`The origin fact "${name}" is empty or holds a line break or "·": ${JSON.stringify(value)}`);
		}
	}
	return origin;
}

export function originLine(origin: Origin): string {
	const { run, machine, sandbox, role, model } = factsThatFitOneLine(origin);
	return `${LINE_START}${[run, machine, sandbox, role, model].join(BETWEEN_FACTS)}`;
}

export function parseOriginLine(line: string): Origin | undefined {
	if (!line.startsWith(LINE_START)) {
		return undefined;
	}
	const [run, machine, sandbox, roleName, model, ...more] = line.slice(LINE_START.length).split(BETWEEN_FACTS);
	const role = ROLES.find((candidate) => candidate === roleName);
	if (!run || !machine || !sandbox || !role || !model || more.length > 0) {
		return undefined;
	}
	return { run, machine, sandbox, role, model };
}

export function originOfDocument(document: string): Origin | undefined {
	return parseOriginLine(document.trimEnd().split("\n").at(-1) ?? "");
}
