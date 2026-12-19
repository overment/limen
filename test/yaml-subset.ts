export type Yaml = string | readonly Yaml[] | { readonly [key: string]: Yaml };
type Line = { readonly indent: number; readonly text: string; readonly number: number };
type Read = { readonly value: Yaml; readonly next: number };

const KEY = /^([A-Za-z_][\w-]*):(?: (.*))?$/;
const FOLDED_WITH_NO_LAST_BREAK = ">-";
const STARTS_THAT_THE_SUBSET_DOES_NOT_READ = /^[&*!|>%@"{,?#]/;

const fail = (line: Line | undefined, why: string): never => {
	throw new Error(`line ${line?.number ?? "at the end"}: ${why}`);
};

function linesOf(text: string): Line[] {
	return text.split("\n").flatMap((raw, index) => {
		const line = { indent: raw.length - raw.trimStart().length, text: raw.trim(), number: index + 1 };
		if (/^ *\t/.test(raw) || raw.trimEnd() !== raw) {
			fail(line, "a tab in the indent, or a space at the end");
		}
		return line.text ? [line] : [];
	});
}

function scalar(text: string, line: Line): Yaml {
	const flow = /^\[(.*)\]$/.exec(text);
	if (flow) {
		return (flow[1] ?? "").split(", ").map((item) => scalar(item, line));
	}
	const quoted = /^'((?:[^']|'')*)'$/.exec(text);
	if (quoted) {
		return (quoted[1] ?? "").replaceAll("''", "'");
	}
	if (!text || STARTS_THAT_THE_SUBSET_DOES_NOT_READ.test(text) || text.includes(": ") || text.includes(" #")) {
		fail(line, `a scalar outside the subset: ${text}`);
	}
	return text;
}

function folded(lines: readonly Line[], start: number, indent: number): Read {
	const indentOfTheText = lines[start]?.indent ?? 0;
	let next = start;
	const parts: string[] = [];
	while ((lines[next]?.indent ?? 0) > indent) {
		const line = lines[next];
		if (line?.indent !== indentOfTheText) {
			fail(line, "a folded line with another indent");
		}
		parts.push(line?.text ?? "");
		next += 1;
	}
	return { value: parts.join(" "), next };
}

function valueAfterKey(lines: readonly Line[], index: number, indent: number, rest: string | undefined): Read {
	const line = lines[index];
	if (rest === FOLDED_WITH_NO_LAST_BREAK) {
		return folded(lines, index + 1, indent);
	}
	if (rest !== undefined && line) {
		return { value: scalar(rest, line), next: index + 1 };
	}
	const inner = lines[index + 1]?.indent ?? 0;
	return inner > indent ? block(lines, index + 1, inner) : fail(line, "a key with no value");
}

function mapping(lines: readonly Line[], start: number, indent: number): Read {
	const value: Record<string, Yaml> = {};
	let next = start;
	while (next < lines.length && lines[next]?.indent === indent) {
		const line = lines[next];
		const [, key, rest] = KEY.exec(line?.text ?? "") ?? [];
		if (key === undefined || key in value) {
			fail(line, "not a key of this mapping, or a key named two times");
		}
		const read = valueAfterKey(lines, next, indent, rest);
		value[key ?? ""] = read.value;
		next = read.next;
	}
	return { value, next };
}

function sequence(lines: readonly Line[], start: number, indent: number): Read {
	const value: Yaml[] = [];
	let next = start;
	while (next < lines.length && lines[next]?.indent === indent && lines[next]?.text.startsWith("- ")) {
		const line = lines[next];
		const item = line?.text.slice(2) ?? "";
		if (!KEY.test(item) && line) {
			value.push(scalar(item, line));
			next += 1;
			continue;
		}
		const asAMapping = [...lines];
		asAMapping[next] = { indent: indent + 2, text: item, number: line?.number ?? 0 };
		const read = mapping(asAMapping, next, indent + 2);
		value.push(read.value);
		next = read.next;
	}
	return { value, next };
}

function block(lines: readonly Line[], start: number, indent: number): Read {
	const first = lines[start];
	return first?.text.startsWith("- ") ? sequence(lines, start, indent) : mapping(lines, start, indent);
}

export function readYamlSubset(text: string): Yaml {
	const lines = linesOf(text);
	const read = block(lines, 0, 0);
	if (read.next !== lines.length) {
		fail(lines[read.next], "a line that the subset does not read");
	}
	return read.value;
}
