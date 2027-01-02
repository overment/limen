import { REPOSITORY_NAME } from "../host/config.ts";
import { type Exec, succeeded } from "../host/exec.ts";
import { type Fields, fieldsOf, parseJson, textIn } from "./api-json.ts";
import { sameName } from "./names.ts";
import { REPOSITORY_FIELDS, sameRepositoryOwner, TITLE_PROOF, titleBy, writersOf } from "./nearby-titles.ts";
import { withOneTimeLimit } from "./result-of-the-base.ts";
import { withoutSecrets } from "./without-secrets.ts";

const MOST_MEMBERS = 8;
const MOST_PARENTS = 4;
const MOST_CHILDREN = 5;
const MOST_TITLE_CHARACTERS = 160;
const MOST_BODY_BYTES = 16 * 1024;
const MOST_BYTES_OF_ALL_BODIES = 32 * 1024;
const WHAT = "landing issue family";
const object = (value: unknown) => fieldsOf(value, WHAT);
const issueNumber = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
const identity = "id number repository { databaseId }";
const children = `subIssues(first: ${MOST_CHILDREN}) { totalCount nodes { ${identity} } }`;
const beginParents = `parent { ${identity} `.repeat(MOST_PARENTS - 1);
const ancestors = `${beginParents}parent { id }${" }".repeat(MOST_PARENTS - 1)}`;
const links = `${identity} ${children} parent { ${identity} ${children} ${ancestors} }`;

function familyReader(gh: Exec, repository: string, repositoryId: number) {
	const inTime = withOneTimeLimit(gh);
	const [owner, name] = repository.split("/");
	let first: Fields | undefined;
	const read = (numbers: readonly number[], fields: (n: number) => string, fragments = "") => {
		const query = `query LandingFamily($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY_FIELDS}
    ${numbers.map((n) => `issue${n}: issue(number: ${n}) { ${fields(n)} }`).join("\n    ")}
  }
}
${fragments}`;
		const argv = ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
		const result = object(parseJson(succeeded(inTime({ argv }), WHAT), WHAT));
		const source = object(object(result.data).repository);
		if (
			(result.errors !== undefined && !(Array.isArray(result.errors) && result.errors.length === 0)) ||
			!sameName(textIn(source, "nameWithOwner", WHAT), repository) ||
			source.visibility !== "PRIVATE" ||
			source.databaseId !== repositoryId ||
			!sameRepositoryOwner(first ?? source, source)
		) {
			throw Error("Incomplete or changed repository in landing issue family");
		}
		first ??= source;
		return source;
	};
	return { read, whyNoWriter: writersOf(inTime, repository) };
}

function optionalNode(value: unknown): Fields {
	return value && typeof value === "object" && !Array.isArray(value) ? object(value) : {};
}

function localIssue(value: unknown, repositoryId: number) {
	const node = optionalNode(value);
	const { number, id } = node;
	if (
		typeof number === "number" &&
		issueNumber(number) &&
		typeof id === "string" &&
		/^\S{1,128}$/.test(id) &&
		optionalNode(node.repository).databaseId === repositoryId
	) {
		return { node, number, id };
	}
}

type Issue = NonNullable<ReturnType<typeof localIssue>>;
type Relative = {
	readonly number: number;
	readonly title: string;
	readonly state: "OPEN" | "CLOSED";
	readonly body?: string;
	readonly truncated: boolean;
	readonly withheld?: string;
};
type Member = {
	number: number;
	parents: number[];
	parentChain: "complete" | "unknown" | "truncated";
	siblings: number[];
	siblingsComplete: boolean;
	children: number[];
	childrenComplete: boolean;
};

function childNumbers(node: Fields, self: number, linked: (value: unknown) => Issue | undefined) {
	const { totalCount, nodes } = optionalNode(node.subIssues);
	if (!Array.isArray(nodes)) {
		return { numbers: [], complete: false };
	}
	const numbers = new Set<number>();
	for (const value of nodes.slice(0, MOST_CHILDREN)) {
		const child = linked(value);
		if (child && child.number !== node.number) {
			numbers.add(child.number);
		}
	}
	const complete =
		numbers.size === totalCount && numbers.size === nodes.length && (node.number === self || numbers.has(self));
	numbers.delete(self);
	return { numbers: [...numbers], complete };
}

function observe(member: Member, value: unknown, linked: (value: unknown) => Issue | undefined) {
	const issue = linked(value);
	if (issue?.number !== member.number) {
		return;
	}
	const direct = childNumbers(issue.node, member.number, linked);
	member.children = direct.numbers;
	member.childrenComplete = direct.complete;
	let next = issue.node.parent;
	member.siblingsComplete = next === null;
	while (next !== null) {
		if (member.parents.length === MOST_PARENTS) {
			member.parentChain = next ? "truncated" : "unknown";
			return;
		}
		const parent = linked(next);
		if (!parent || parent.number === member.number || member.parents.includes(parent.number)) {
			return;
		}
		if (!member.parents.length) {
			const siblings = childNumbers(parent.node, member.number, linked);
			member.siblings = siblings.numbers;
			member.siblingsComplete = siblings.complete;
		}
		member.parents.push(parent.number);
		next = parent.node.parent;
	}
	member.parentChain = "complete";
}

function includeBatchLinks(members: Member[]) {
	for (const member of members) {
		const parent = member.parents[0];
		for (const other of members) {
			if (other === member) {
				continue;
			}
			if (parent && other.parents[0] === parent && !member.siblings.includes(other.number)) {
				member.siblings.push(other.number);
				member.siblingsComplete = false;
			}
			if (other.parents[0] === member.number && !member.children.includes(other.number)) {
				member.children.push(other.number);
				member.childrenComplete = false;
			}
		}
	}
}

function bodyLimit(relatives: readonly Relative[]) {
	const sizes = relatives.flatMap(({ body }) => (body ? [Buffer.byteLength(body)] : [])).sort((a, b) => a - b);
	let remaining = MOST_BYTES_OF_ALL_BODIES;
	for (const [index, bytes] of sizes.entries()) {
		const share = Math.min(MOST_BODY_BYTES, remaining / (sizes.length - index));
		if (bytes > share) {
			return share;
		}
		remaining -= bytes;
	}
	return MOST_BODY_BYTES;
}

function excerpt(text: string, limit: number) {
	const bytes = Buffer.from(text);
	const cut = "\n[…]\n";
	let head = Math.floor((limit - Buffer.byteLength(cut)) / 2);
	let tail = bytes.length - head;
	while (((bytes[head] ?? 0) & 0xc0) === 0x80) {
		head--;
	}
	while (((bytes[tail] ?? 0) & 0xc0) === 0x80) {
		tail++;
	}
	return `${bytes.toString("utf8", 0, head)}${cut}${bytes.toString("utf8", tail)}`;
}

function details(
	{ read, whyNoWriter }: ReturnType<typeof familyReader>,
	members: readonly Member[],
	ids: ReadonlyMap<number, string>,
	repositoryId: number,
) {
	const parents = new Set(members.flatMap((m) => m.parents));
	const numbers = [...new Set([...parents, ...members.flatMap((m) => [...m.siblings, ...m.children])])];
	if (!numbers.length) {
		return [];
	}
	const parentFields = "body lastEditedAt editor { __typename login }";
	const fields = (n: number) => `id state ...titled ${parents.has(n) ? parentFields : ""}`;
	const source = read(numbers, fields, TITLE_PROOF);
	const relatives = numbers.map((number): Relative => {
		const issue = localIssue(source[`issue${number}`], repositoryId);
		if (issue?.number !== number || issue.id !== ids.get(number)) {
			throw Error("Changed issue in landing issue family");
		}
		const { state } = issue.node;
		if (state !== "OPEN" && state !== "CLOSED") {
			throw Error("Unknown issue state in landing issue family");
		}
		const proof = titleBy(whyNoWriter, issue.node);
		if ("withheld" in proof) {
			return { number, title: "[title withheld]", state, truncated: false, withheld: proof.withheld };
		}
		const name = withoutSecrets(proof.text);
		const title = [...name].slice(0, MOST_TITLE_CHARACTERS).join("");
		const summary: Relative = { number, title, state, truncated: title !== name };
		if (!parents.has(number)) {
			return summary;
		}
		const { lastEditedAt, editor } = issue.node;
		if (lastEditedAt !== null) {
			if (typeof lastEditedAt !== "string" || !Number.isFinite(Date.parse(lastEditedAt))) {
				return { ...summary, withheld: "body edit history unknown" };
			}
			const withheld = whyNoWriter(editor ?? null, "body editor");
			if (withheld) {
				return { ...summary, withheld };
			}
		}
		return { ...summary, body: withoutSecrets(textIn(issue.node, "body", WHAT)) };
	});
	const limit = bodyLimit(relatives);
	return relatives.map((row) => {
		if (!row.body || Buffer.byteLength(row.body) <= limit) {
			return row;
		}
		return { ...row, body: excerpt(row.body, limit), truncated: true };
	});
}

export function landingFamily(gh: Exec, repository: string, issues: readonly number[], repositoryId: number) {
	const observedAt = new Date().toISOString();
	const unique = [...new Set(issues)];
	const numbers = unique.slice(0, MOST_MEMBERS);
	const members: Member[] = numbers.map((number) => ({
		number,
		parents: [],
		parentChain: "unknown",
		siblings: [],
		siblingsComplete: false,
		children: [],
		childrenComplete: false,
	}));
	const observation = { repository, repositoryId, observedAt, members, omitted: unique.slice(numbers.length) };
	const incomplete = { ...observation, complete: false, relatives: [] };
	if (
		!REPOSITORY_NAME.test(repository) ||
		!Number.isSafeInteger(repositoryId) ||
		repositoryId <= 0 ||
		!numbers.length ||
		!numbers.every(issueNumber)
	) {
		return incomplete;
	}
	try {
		const reader = familyReader(gh, repository, repositoryId);
		const source = reader.read(numbers, () => links);
		const ids = new Map<number, string>();
		const identities = new Map<string, number>();
		const linked = (value: unknown) => {
			const issue = localIssue(value, repositoryId);
			if (!issue) {
				return undefined;
			}
			const { id, number } = issue;
			if ((ids.get(number) ?? id) !== id || (identities.get(id) ?? number) !== number) {
				return undefined;
			}
			ids.set(number, id);
			identities.set(id, number);
			return issue;
		};
		for (const member of members) {
			observe(member, source[`issue${member.number}`], linked);
		}
		includeBatchLinks(members);
		const relatives = details(reader, members, ids, repositoryId);
		const complete =
			numbers.length === unique.length &&
			relatives.every((row) => !row.truncated && !row.withheld) &&
			members.every((m) => m.parentChain === "complete" && m.childrenComplete && m.siblingsComplete);
		return { ...observation, complete, relatives };
	} catch {
		return incomplete;
	}
}
