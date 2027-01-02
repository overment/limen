import { messageOf } from "../host/error-facts.ts";
import { type Exec, errorOfATimeLimit, isATimeOut, succeeded } from "../host/exec.ts";
import { type Fields, fieldsOf, listOf, parseJson, textIn } from "./api-json.ts";
import { permissionsLookedUpOnce } from "./comments.ts";
import { sameName } from "./names.ts";
import { mayWrite } from "./triggers.ts";

const CHANGES = "RENAMED_TITLE_EVENT TRANSFERRED_EVENT CONVERTED_NOTE_TO_ISSUE_EVENT CONVERTED_FROM_DRAFT_EVENT";
export const TITLE_FIELDS = `title lastEditedAt author { __typename ... on User { id } }
        timelineItems(itemTypes: [${CHANGES}]) { totalCount }`;
export const REPOSITORY_FIELDS = "databaseId nameWithOwner visibility owner { __typename id }";

export type Title = { readonly text: string } | { readonly withheld: string };
export type NearbyTitles = {
	readonly ownerTitles: ReadonlyMap<number, string>;
	readonly titlesFor: (numbers: readonly number[]) => ReadonlyMap<number, Title>;
};

export const NOT_CHECKED: Title = { withheld: "access not checked" };
export const MOST_MS_OF_ALL_TITLE_CHECKS = 10_000;
const WHAT = "the read of nearby titles";
const LOGIN = /^[A-Za-z0-9_-]+$/;
const HTTP_STATUS = /\(HTTP \d{3}\)/;
const ACTOR = "actor { ...account }";

export const TITLE_PROOF = `fragment titled on Issue {
  number title repository { databaseId } author { ...account }
  timelineItems(last: 1, itemTypes: [${CHANGES}]) {
    nodes {
      ... on RenamedTitleEvent { ${ACTOR} }
      ... on TransferredEvent { ${ACTOR} }
      ... on ConvertedNoteToIssueEvent { ${ACTOR} }
      ... on ConvertedFromDraftEvent { ${ACTOR} }
    }
  }
}
fragment account on Actor { __typename login }`;

const queryOf = (numbers: readonly number[]) => `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY_FIELDS}
    ${numbers.map((number) => `issue${number}: issue(number: ${number}) { ...titled }`).join("\n    ")}
  }
}
${TITLE_PROOF}`;

function idOf(value: unknown, type: "User" | "Organization") {
	if (!value || typeof value !== "object" || !("__typename" in value) || value.__typename !== type) {
		return undefined;
	}
	return "id" in value && typeof value.id === "string" && /^\S+$/.test(value.id) ? value.id : undefined;
}

function originalTitleBy(owner: string, { title, lastEditedAt, author, timelineItems }: Fields) {
	const unchanged =
		lastEditedAt === null &&
		timelineItems &&
		typeof timelineItems === "object" &&
		"totalCount" in timelineItems &&
		timelineItems.totalCount === 0;
	return unchanged && idOf(author, "User") === owner && typeof title === "string" && title ? title : undefined;
}

function withinOneTimeLimit(gh: Exec): Exec {
	const end = performance.now() + MOST_MS_OF_ALL_TITLE_CHECKS;
	return (call) => {
		const timeoutMs = Math.ceil(end - performance.now());
		if (timeoutMs <= 0) {
			throw errorOfATimeLimit(`No time is left for ${WHAT}.`);
		}
		return gh({ ...call, timeoutMs });
	};
}

function faultOf(check: string, error: unknown) {
	if (isATimeOut(error)) {
		return `${check} timed out`;
	}
	const status = HTTP_STATUS.exec(messageOf(error))?.[0];
	return status ? `${check} failed ${status}` : `${check} failed`;
}

type WhyNoWriter = (account: unknown, who: string) => string | undefined;

export function writersOf(gh: Exec, repository: string): WhyNoWriter {
	const permissionOf = permissionsLookedUpOnce(gh, repository);
	const faults = new Map<string, string>();
	return (account, who) => {
		if (account === null) {
			return `${who} unknown`;
		}
		const { __typename, login } = fieldsOf(account, WHAT);
		if (__typename !== "User") {
			return `${who} is not a person`;
		}
		if (typeof login !== "string" || !LOGIN.test(login)) {
			return `${who} unknown`;
		}
		try {
			return faults.get(login) ?? (mayWrite(permissionOf(login)) ? undefined : `${who} has no write access`);
		} catch (error) {
			const fault = faultOf("access check", error);
			faults.set(login, fault);
			return fault;
		}
	};
}

export function titleBy(whyNoWriter: WhyNoWriter, issue: Fields): Title {
	const text = textIn(issue, "title", WHAT);
	const changes = listOf(fieldsOf(issue.timelineItems, WHAT).nodes, WHAT);
	const withheld =
		whyNoWriter(issue.author, "author") ??
		changes.map((change) => whyNoWriter(fieldsOf(change, WHAT).actor, "last title editor")).find(Boolean);
	return withheld ? { withheld } : { text };
}

export function sameRepositoryOwner(polled: Fields, now: Fields) {
	return (["User", "Organization"] as const).some((type) => {
		const id = idOf(polled.owner, type);
		return id !== undefined && idOf(now.owner, type) === id;
	});
}

function repositoryNow(gh: Exec, polled: Fields, numbers: readonly number[]) {
	const repository = textIn(polled, "nameWithOwner", WHAT);
	const [owner, name] = repository.split("/");
	const argv = ["api", "graphql", "-f", `query=${queryOf(numbers)}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
	const response = fieldsOf(parseJson(succeeded(gh({ argv }), WHAT), WHAT), WHAT);
	const complete = response.errors === undefined || (Array.isArray(response.errors) && response.errors.length === 0);
	const now = fieldsOf(fieldsOf(response.data, WHAT).repository, WHAT);
	if (
		!complete ||
		!sameRepositoryOwner(polled, now) ||
		now.databaseId !== polled.databaseId ||
		!sameName(textIn(now, "nameWithOwner", WHAT), repository) ||
		now.visibility !== "PRIVATE"
	) {
		throw new Error(`Incomplete or changed repository in ${WHAT}.`);
	}
	return now;
}

function checkedTitles(gh: Exec, polled: Fields, numbers: readonly number[]): ReadonlyMap<number, Title> {
	const inTime = withinOneTimeLimit(gh);
	try {
		const now = repositoryNow(inTime, polled, numbers);
		const whyNoWriter = writersOf(inTime, textIn(polled, "nameWithOwner", WHAT));
		return new Map(
			numbers.map((number) => {
				const issue = fieldsOf(now[`issue${number}`], WHAT);
				if (issue.number !== number || fieldsOf(issue.repository, WHAT).databaseId !== polled.databaseId) {
					throw new Error(`Another issue in ${WHAT}.`);
				}
				return [number, titleBy(whyNoWriter, issue)];
			}),
		);
	} catch (error) {
		const withheld = faultOf("title check", error);
		return new Map(numbers.map((number) => [number, { withheld }]));
	}
}

export function nearbyTitles(gh: Exec | undefined, polled: Fields, issues: ReadonlyMap<number, Fields>): NearbyTitles {
	const owner = idOf(polled.owner, "User");
	const ownerTitles = new Map<number, string>();
	const known = new Map<number, Title>();
	for (const [number, issue] of issues) {
		const text = owner && originalTitleBy(owner, issue);
		if (text) {
			ownerTitles.set(number, text);
			known.set(number, { text });
		}
	}
	const mayCheck = polled.visibility === "PRIVATE" && (owner ?? idOf(polled.owner, "Organization")) !== undefined;
	const titlesFor = (numbers: readonly number[]) => {
		const unknown = numbers.filter((number) => !known.has(number) && issues.has(number));
		if (gh && mayCheck && unknown.length > 0) {
			for (const [number, title] of checkedTitles(gh, polled, unknown)) {
				known.set(number, title);
			}
		}
		return new Map(numbers.map((number) => [number, known.get(number) ?? NOT_CHECKED]));
	};
	return { ownerTitles, titlesFor };
}
