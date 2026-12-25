const FIELDS = ["area", "claim", "impact", "evidence", "uncertainty"] as const;
const MOST_FIELD_BYTES = 512;
export const MOST_PROPOSAL_BYTES = 2048;

type StructuredProposal = Readonly<Record<(typeof FIELDS)[number], string>>;
type FreeTextProposal = { readonly freeText: string };
export type KnowledgeProposal = StructuredProposal | FreeTextProposal;
type ProposalReading = { readonly proposal?: KnowledgeProposal; readonly problem?: string };

const field = { type: "string", minLength: 1, maxLength: MOST_FIELD_BYTES };
const structured = {
	type: "object",
	properties: Object.fromEntries(FIELDS.map((name) => [name, field])),
	required: FIELDS,
	additionalProperties: false,
};
const plainText = { type: "string", description: "The same content as plain text." };
const keepAnyOtherShapeWithoutRejectingTheHandoff = { description: "Any other value is kept as plain text." };
export const optionalProposal = {
	description: `Optional public observation on the final call only. Plain text, or an object with the text fields ${FIELDS.join(", ")}. At most ${MOST_PROPOSAL_BYTES} UTF-8 bytes in all.`,
	anyOf: [structured, plainText, keepAnyOtherShapeWithoutRejectingTheHandoff],
};

const UNSAFE_IN_ONE_LINE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u;
const UNSAFE_IN_TEXT = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u;

const isAnObject = (value: unknown): value is object => typeof value === "object" && value !== null;

export const isFreeText = (value: unknown): value is FreeTextProposal =>
	isAnObject(value) && Object.keys(value).length === 1 && "freeText" in value && typeof value.freeText === "string";

function validField(value: unknown): value is string {
	return (
		typeof value === "string" &&
		Buffer.byteLength(value) <= MOST_FIELD_BYTES &&
		value.trim() !== "" &&
		!UNSAFE_IN_ONE_LINE.test(value)
	);
}

function validShape(data: Record<string, unknown>): data is StructuredProposal {
	return Object.keys(data).length === FIELDS.length && FIELDS.every((name) => validField(data[name]));
}

function structuredIn(value: unknown): StructuredProposal | undefined {
	if (!isAnObject(value) || Array.isArray(value)) {
		return undefined;
	}
	const data = { ...value };
	return validShape(data) && Buffer.byteLength(JSON.stringify(data)) <= MOST_PROPOSAL_BYTES ? data : undefined;
}

function withJsonOpened(value: unknown): unknown {
	if (typeof value !== "string") {
		return value;
	}
	try {
		const parsed: unknown = JSON.parse(value);
		return isAnObject(parsed) ? parsed : value;
	} catch {
		return value;
	}
}

function asLinesWithNoJsonEscape(value: unknown): string {
	if (Array.isArray(value)) {
		return value.map(asLinesWithNoJsonEscape).join("\n");
	}
	return isAnObject(value)
		? Object.entries(value)
				.map(([name, content]) => `${name}: ${asLinesWithNoJsonEscape(content)}`)
				.join("\n")
		: String(value ?? "");
}

function problemOf(text: string): string | undefined {
	const bytes = Buffer.byteLength(text);
	if (bytes > MOST_PROPOSAL_BYTES) {
		return `it has ${bytes} UTF-8 bytes and the limit is ${MOST_PROPOSAL_BYTES}`;
	}
	const code = UNSAFE_IN_TEXT.exec(text)?.[0].codePointAt(0);
	return code === undefined
		? undefined
		: `it holds the control or invisible character U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function readProposal(value: unknown): ProposalReading {
	const given = withJsonOpened(isFreeText(value) ? value.freeText : value);
	const proposal = structuredIn(given);
	if (proposal) {
		return { proposal };
	}
	const freeText = asLinesWithNoJsonEscape(given).replaceAll(/\r\n?/g, "\n").trim();
	const problem = problemOf(freeText);
	if (problem) {
		return { problem };
	}
	return freeText === "" ? {} : { proposal: { freeText } };
}
