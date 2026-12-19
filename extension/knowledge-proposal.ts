const FIELDS = ["area", "claim", "impact", "evidence", "uncertainty"] as const;
const MOST_FIELD_BYTES = 512;
export const MOST_PROPOSAL_BYTES = 2048;

export type KnowledgeProposal = Readonly<Record<(typeof FIELDS)[number], string>>;

const field = { type: "string", minLength: 1, maxLength: MOST_FIELD_BYTES };
const proposal = {
	type: "object",
	properties: Object.fromEntries(FIELDS.map((name) => [name, field])),
	required: FIELDS,
	additionalProperties: false,
};

const discardInvalidWithoutRejectingHandoff = { description: "Any other value is discarded." };
export const optionalProposal = {
	description: `Optional public observation on the final call only. One line per field, ${MOST_FIELD_BYTES} UTF-8 bytes each, ${MOST_PROPOSAL_BYTES} bytes total.`,
	anyOf: [proposal, discardInvalidWithoutRejectingHandoff],
};

function validField(value: unknown): value is string {
	return (
		typeof value === "string" &&
		Buffer.byteLength(value) <= MOST_FIELD_BYTES &&
		value.trim() !== "" &&
		!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u.test(value)
	);
}

function validShape(data: Record<string, unknown>): data is KnowledgeProposal {
	return Object.keys(data).length === FIELDS.length && FIELDS.every((name) => validField(data[name]));
}

export function knowledgeProposal(value: unknown): KnowledgeProposal | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const data = { ...value };
	return validShape(data) && Buffer.byteLength(JSON.stringify(data)) <= MOST_PROPOSAL_BYTES ? data : undefined;
}
