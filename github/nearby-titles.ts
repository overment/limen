import type { Exec } from "../host/exec.ts";
import { type Fields, fieldsOf, listOf, numberIn, parseJson, textIn } from "./api-json.ts";
import { sameName } from "./names.ts";
import { mayWrite, PERMISSIONS } from "./triggers.ts";

const CHANGES = "RENAMED_TITLE_EVENT TRANSFERRED_EVENT CONVERTED_NOTE_TO_ISSUE_EVENT CONVERTED_FROM_DRAFT_EVENT";
export const TITLE_FIELDS = `title lastEditedAt author { __typename ... on User { id } }
        timelineItems(itemTypes: [${CHANGES}]) { totalCount }`;
export const REPOSITORY_FIELDS = "databaseId nameWithOwner visibility owner { __typename id }";

const MOST_COLLABORATORS = 50;
const MOST_OPEN_ISSUES = 100;
const PROOF_TIMEOUT_MS = 5000;
const WHAT = "the optional proof of nearby titles";
const QUERY = `query($owner: String!, $name: String!) {
  rateLimit { cost }
  repository(owner: $owner, name: $name) {
    ${REPOSITORY_FIELDS}
    collaborators(first: ${MOST_COLLABORATORS}, affiliation: ALL) {
      totalCount pageInfo { hasNextPage } edges { permission node { __typename id } }
    }
    issues(states: OPEN, first: ${MOST_OPEN_ISSUES}) {
      totalCount pageInfo { hasNextPage } nodes {
        number ${TITLE_FIELDS}
      }
    }
  }
}`;

function idOf(value: unknown, type: "User" | "Organization") {
	if (!value || typeof value !== "object" || !("__typename" in value) || value.__typename !== type) {
		return undefined;
	}
	return "id" in value && typeof value.id === "string" && /^\S+$/.test(value.id) ? value.id : undefined;
}

function originalTitle({ title, lastEditedAt, author, timelineItems }: Fields) {
	const id = idOf(author, "User");
	if (!id || lastEditedAt !== null || typeof title !== "string" || !title) {
		return undefined;
	}
	if (
		timelineItems &&
		typeof timelineItems === "object" &&
		"totalCount" in timelineItems &&
		timelineItems.totalCount === 0
	) {
		return { id, title };
	}
	return undefined;
}

function completePage(value: unknown, key: "edges" | "nodes", limit: number) {
	const connection = fieldsOf(value, WHAT);
	const rows = listOf(connection[key], WHAT);
	const info = fieldsOf(connection.pageInfo, WHAT);
	if (info.hasNextPage !== false || rows.length > limit || connection.totalCount !== rows.length) {
		throw new Error(`Incomplete page in ${WHAT}.`);
	}
	return rows.map((row) => fieldsOf(row, WHAT));
}

function writersOf(repository: Fields) {
	const seen = new Set<string>();
	const writers = new Set<string>();
	for (const edge of completePage(repository.collaborators, "edges", MOST_COLLABORATORS)) {
		const id = idOf(edge.node, "User");
		const permission = PERMISSIONS.find((level) => level.toUpperCase() === edge.permission);
		if (!id || seen.has(id) || !permission) {
			throw new Error(`Uncertain permission in ${WHAT}.`);
		}
		seen.add(id);
		if (mayWrite(permission)) {
			writers.add(id);
		}
	}
	return writers;
}

type Original = { readonly id: string; readonly title: string };

function confirmedTitles(repository: Fields, candidates: ReadonlyMap<number, Original>) {
	const writers = writersOf(repository);
	const seen = new Set<number>();
	const titles = new Map<number, string>();
	for (const row of completePage(repository.issues, "nodes", MOST_OPEN_ISSUES)) {
		const number = numberIn(row, "number", WHAT);
		if (!Number.isSafeInteger(number) || number <= 0 || seen.has(number)) {
			throw new Error(`Invalid or repeated issue in ${WHAT}.`);
		}
		seen.add(number);
		const before = candidates.get(number);
		const now = originalTitle(row);
		if (now && before?.id === now.id && before.title === now.title && writers.has(now.id)) {
			titles.set(number, now.title);
		}
	}
	return titles;
}

function proofAtStart(gh: Exec, polled: Fields, organization: string) {
	const repository = textIn(polled, "nameWithOwner", WHAT);
	const [owner, name] = repository.split("/");
	const argv = ["api", "graphql", "-f", `query=${QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
	const answer = gh({ argv, timeoutMs: PROOF_TIMEOUT_MS });
	if (answer.status !== 0) {
		return undefined;
	}
	const response = fieldsOf(parseJson(answer.stdout, WHAT), WHAT);
	if (response.errors !== undefined && !(Array.isArray(response.errors) && response.errors.length === 0)) {
		return undefined;
	}
	const fresh = fieldsOf(fieldsOf(response.data, WHAT).repository, WHAT);
	if (
		fresh.databaseId !== polled.databaseId ||
		!sameName(textIn(fresh, "nameWithOwner", WHAT), repository) ||
		idOf(fresh.owner, "Organization") !== organization ||
		fresh.visibility !== "PRIVATE"
	) {
		return undefined;
	}
	return fresh;
}

export function titlesForRun(gh: Exec | undefined, polled: Fields, issues: ReadonlyMap<number, Fields>) {
	const titles = new Map<number, string>();
	const owner = idOf(polled.owner, "User");
	const organization = idOf(polled.owner, "Organization");
	const candidates = new Map<number, Original>();
	for (const [number, node] of issues) {
		const original = originalTitle(node);
		if (!original || !Number.isSafeInteger(number) || number <= 0) {
			continue;
		}
		if (original.id === owner) {
			titles.set(number, original.title);
		} else if (organization && gh) {
			candidates.set(number, original);
		}
	}
	if (!gh || !organization || polled.visibility !== "PRIVATE" || !candidates.size || issues.size > MOST_OPEN_ISSUES) {
		return titles;
	}
	try {
		const fresh = proofAtStart(gh, polled, organization);
		return fresh ? confirmedTitles(fresh, candidates) : titles;
	} catch {
		return titles;
	}
}
