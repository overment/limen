import { type Fields, oneObjectOrItsFault } from "./api-json.ts";

const SIGN_THAT_WOULD_END_THE_LINE = ">";
const SAME_SIGN_AS_A_JSON_ESCAPE = "\\u003e";

export const hiddenLine = (kind: string, data: object) =>
	`<!-- limen-${kind} ${JSON.stringify(data).replaceAll(SIGN_THAT_WOULD_END_THE_LINE, SAME_SIGN_AS_A_JSON_ESCAPE)} -->`;

export function hiddenDataIn(kind: string, text: string): Fields | undefined {
	const [, json] = new RegExp(`^<!-- limen-${kind} (\\{.*\\}) -->$`, "m").exec(text) ?? [];
	if (json === undefined) {
		return undefined;
	}
	const fields = oneObjectOrItsFault(json);
	return typeof fields === "string" ? undefined : fields;
}

const A_HIDDEN_LINE = /^<!-- limen-[a-z-]+( \{.*\})? -->$/;

export const withoutHiddenLines = (text: string) =>
	text
		.split("\n")
		.filter((line) => !A_HIDDEN_LINE.test(line.trim()))
		.join("\n");
