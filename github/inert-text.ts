const OPENING_FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
const MENTION = /(^|[^\w`@/.-])(@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9_-]+)?)(?![\w-])/g;
const REFERENCE = /(^|[^\w`&/#-])((?:[\w.-]+\/[\w.-]+)?#\d+|GH-\d+)(?![\w-])/g;
const START_OF_A_TAG = /<(?=[A-Za-z/!?])/g;
const START_OF_A_TAG_THAT_FOLDS_OR_HIDES = /<(?=\/?(?:details|summary)\b|!--)/gi;
const ESCAPED_ANGLE = "&lt;";
const START_OF_A_QUOTE = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)>/;
const QUOTE_AS_TEXT = "$1\\>";

const asCode = (_whole: string, before: string, words: string) => `${before}\`${words}\``;

function inertOutsideCode(text: string): string {
	return text.replace(START_OF_A_TAG, ESCAPED_ANGLE).replace(MENTION, asCode).replace(REFERENCE, asCode);
}

function inertLine(line: string): string {
	let done = "";
	let from = 0;
	for (const span of line.matchAll(CODE_SPAN)) {
		done += inertOutsideCode(line.slice(from, span.index)) + span[0];
		from = span.index + span[0].length;
	}
	return done + inertOutsideCode(line.slice(from));
}

type Fence = { readonly indent: string; readonly mark: string };

const neverAFence = (line: string) =>
	line.replace(OPENING_FENCE, (_whole, indent: string, mark: string) => `${indent}${mark.replaceAll(/./g, "\\$&")}`);

function fenceAfterLine(fence: Fence | undefined, line: string): Fence | undefined {
	if (fence) {
		const [, closing] = CLOSING_FENCE.exec(line) ?? [];
		return closing?.startsWith(fence.mark) ? undefined : fence;
	}
	const [, indent = "", mark] = OPENING_FENCE.exec(line) ?? [];
	return mark === undefined ? undefined : { indent, mark };
}

export function endsInsideFence(text: string): boolean {
	const open = (lines: string[]) => lines.reduce<Fence | undefined>(fenceAfterLine, undefined) !== undefined;
	return open(text.split("\n")) || (text.includes("\r") && open(text.split(/\r\n?|\n/)));
}

export function inertText(text: string): string {
	let fence: Fence | undefined;
	const lines = text.split("\n").map((line) => {
		const inside = fence !== undefined;
		fence = fenceAfterLine(fence, line);
		return inside || fence ? line : inertLine(line.replace(START_OF_A_QUOTE, QUOTE_AS_TEXT));
	});
	const closed = fence === undefined ? lines : [...lines, `${fence.indent}${fence.mark}`];
	return closed.join("\n").replace(START_OF_A_TAG_THAT_FOLDS_OR_HIDES, ESCAPED_ANGLE);
}

export function inertAfterALabel(text: string): string {
	const [first = "", ...rest] = text.split("\n");
	return inertText([neverAFence(first), ...rest].join("\n"));
}
