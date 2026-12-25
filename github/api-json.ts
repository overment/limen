import { type Answer, type Exec, succeeded } from "../host/exec.ts";

export type Fields = Readonly<Record<string, unknown>>;

export const numberOfJsonKeys = (json: string) => json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1;

export function parseJson(text: string, what: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${what} is not JSON: ${text.slice(0, 80)}`);
	}
}

export function fieldsOf(value: unknown, what: string): Fields {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${what} is not an object.`);
	}
	return { ...value };
}

export function listOf(value: unknown, what: string): readonly unknown[] {
	if (!Array.isArray(value)) {
		throw new Error(`${what} is not a list.`);
	}
	return value;
}

export function textIn(fields: Fields, name: string, what: string): string {
	const value = fields[name];
	if (typeof value !== "string") {
		throw new Error(`The field "${name}" of ${what} is not text.`);
	}
	return value;
}

export function numberIn(fields: Fields, name: string, what: string): number {
	const value = fields[name];
	if (typeof value !== "number") {
		throw new Error(`The field "${name}" of ${what} is not a number.`);
	}
	return value;
}

export const textOrEmpty = (fields: Fields, name: string) => {
	const value = fields[name];
	return typeof value === "string" ? value : "";
};

const ACCOUNT_TYPE_OF_AN_APP = "Bot";

export const loginOf = (user: unknown, what: string) => textIn(fieldsOf(user, what), "login", what);
export const isAnApp = (user: unknown, what: string) => fieldsOf(user, what).type === ACCOUNT_TYPE_OF_AN_APP;
export const labelNamesOf = (fields: Fields) =>
	listOf(fields.labels, "the labels").map((label) => textIn(fieldsOf(label, "a label"), "name", "a label"));

export function oneObjectOrItsFault(text: string): Readonly<Record<string, unknown>> | string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return "is not JSON";
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return "does not hold one JSON object";
	}
	return { ...parsed };
}

export function readPages(gh: Exec, path: string, what: string): unknown[] {
	const answer = succeeded(gh({ argv: ["api", "--paginate", "--slurp", path] }), what);
	const pages = listOf(parseJson(answer, what), what);
	if (pages.length === 0) {
		throw new Error(`${what} returned no page.`);
	}
	return pages.flatMap((page) => listOf(page, `a page of ${what}`));
}

export function readObject(gh: Exec, path: string, what: string): Fields {
	const answer = succeeded(gh({ argv: ["api", path] }), `the read of ${what}`);
	return fieldsOf(parseJson(answer, what), what);
}

const ERRORS_THAT_HIDE_A_PART = ["FORBIDDEN", "NOT_FOUND"];

function hidesOnly(error: unknown, part: string): boolean {
	const { type, path } = fieldsOf(error, "an error of GraphQL");
	return ERRORS_THAT_HIDE_A_PART.includes(String(type)) && Array.isArray(path) && path.includes(part);
}

export function graphqlResponse(answer: Answer, what: string, partThatMayBeHidden: string): Fields {
	const response = answer.status === 0 ? "" : oneObjectOrItsFault(answer.stdout);
	if (typeof response !== "string" && Array.isArray(response.errors) && response.errors.length > 0) {
		const { errors, ...shown } = response;
		if (response.errors.every((error) => hidesOnly(error, partThatMayBeHidden))) {
			return shown;
		}
	}
	return fieldsOf(parseJson(succeeded(answer, what), what), what);
}
