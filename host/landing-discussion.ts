import { fieldsOf, listOf, numberIn, parseJson, textIn } from "../github/api-json.ts";
import { sameName } from "../github/names.ts";
import { REPOSITORY_FIELDS, sameRepositoryOwner, writersOf } from "../github/nearby-titles.ts";
import { originOfDocument } from "../github/origin.ts";
import { withOneTimeLimit } from "../github/result-of-the-base.ts";
import { personAddressedBy } from "../github/triggers.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import { REPOSITORY_NAME } from "./config.ts";
import { secretsOfTheMachine } from "./engine.ts";
import { type Exec, succeeded } from "./exec.ts";
import type { Host } from "./tick-state.ts";

const MOST_COMMENTS = 8;
const MOST_BYTES = 16 * 1024;
const MOST_JSON_BYTES_PER_BODY = 1536;
const WHAT = "landing issue discussion";
const object = (value: unknown) => fieldsOf(value, WHAT);
const query = `query LandingDiscussion($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY_FIELDS}
    issue(number: $number) {
      __typename id number repository { databaseId owner { __typename id } }
      comments(last: ${MOST_COMMENTS}) {
        totalCount nodes {
          fullDatabaseId issue { id } repository { databaseId }
          isMinimized publishedAt createdAt lastEditedAt bodyText
          author { __typename login } editor { __typename login }
        }
      }
    }
  }
}`;

function recentComments(gh: Exec, repository: string, issue: number, repositoryId: number) {
	const [owner, name] = repository.split("/");
	const argv = [
		"api",
		"graphql",
		"-f",
		`query=${query}`,
		"-f",
		`owner=${owner}`,
		"-f",
		`name=${name}`,
		"-F",
		`number=${issue}`,
	];
	const answer = object(parseJson(succeeded(gh({ argv }), WHAT), WHAT));
	const source = object(object(answer.data).repository);
	const item = object(source.issue);
	const id = textIn(item, "id", WHAT);
	const issueRepository = object(item.repository);
	if (
		(answer.errors !== undefined && !(Array.isArray(answer.errors) && answer.errors.length === 0)) ||
		!sameName(textIn(source, "nameWithOwner", WHAT), repository) ||
		source.visibility !== "PRIVATE" ||
		source.databaseId !== repositoryId ||
		!sameRepositoryOwner(source, issueRepository) ||
		item.__typename !== "Issue" ||
		item.number !== issue ||
		issueRepository.databaseId !== repositoryId ||
		!/^\S{1,128}$/.test(id)
	) {
		throw Error("Unverified landing issue");
	}
	const page = object(item.comments);
	const total = numberIn(page, "totalCount", WHAT);
	const nodes = listOf(page.nodes, WHAT);
	if (!Number.isSafeInteger(total) || total < nodes.length || nodes.length > MOST_COMMENTS) {
		throw Error("Invalid landing comment count");
	}
	const ids = new Set<number>();
	const comments = nodes.map((value) => {
		const row = object(value);
		const number = Number(row.fullDatabaseId);
		if (
			object(row.issue).id !== id ||
			object(row.repository).databaseId !== repositoryId ||
			!Number.isSafeInteger(number) ||
			number <= 0 ||
			ids.has(number) ||
			(row.fullDatabaseId !== number && row.fullDatabaseId !== String(number))
		) {
			throw Error("Unverified landing comment");
		}
		ids.add(number);
		return { id: number, row };
	});
	return { total, comments };
}

const timestamp = (value: unknown): value is string =>
	typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) && Number.isFinite(Date.parse(value));

function excerpt(text: string) {
	let remaining = MOST_JSON_BYTES_PER_BODY;
	let body = "";
	for (const character of text) {
		remaining -= Buffer.byteLength(JSON.stringify(character)) - 2;
		if (remaining < 0) {
			break;
		}
		body += character;
	}
	return { body, truncated: body !== text };
}

export function landingDiscussion(
	host: Pick<Host, "gh" | "repository" | "engine">,
	issue: number,
	repositoryId: number,
): string {
	const { repository } = host;
	const observedAt = new Date().toISOString();
	const unavailable = { observedAt, complete: false, omitted: "unknown", unavailable: true };
	if (
		repository.length > 140 ||
		!REPOSITORY_NAME.test(repository) ||
		!Number.isSafeInteger(repositoryId) ||
		repositoryId <= 0 ||
		!Number.isSafeInteger(issue) ||
		issue <= 0 ||
		issue > 2_147_483_647
	) {
		return JSON.stringify(unavailable);
	}
	const scope = { observedAt, repository, repositoryId, issue };
	try {
		const gh = withOneTimeLimit(host.gh);
		const page = recentComments(gh, repository, issue, repositoryId);
		const whyNoWriter = writersOf(gh, repository);
		const secrets = secretsOfTheMachine(host.engine.environment);
		const writer = (account: unknown) => {
			const login = account && object(account).login;
			if (typeof login !== "string" || login.length > 39 || withoutSecrets(login, secrets) !== login) {
				return;
			}
			return whyNoWriter(account, "writer") ? undefined : login;
		};
		const comments = page.comments.flatMap(({ id, row }) => {
			const { createdAt, lastEditedAt, bodyText } = row;
			if (
				row.isMinimized !== false ||
				!timestamp(row.publishedAt) ||
				!timestamp(createdAt) ||
				(lastEditedAt === null ? row.editor !== null : !timestamp(lastEditedAt)) ||
				typeof bodyText !== "string" ||
				personAddressedBy(bodyText) ||
				originOfDocument(bodyText)
			) {
				return [];
			}
			const author = writer(row.author);
			if (!author) {
				return [];
			}
			const editor = lastEditedAt === null ? null : writer(row.editor);
			if (editor === undefined) {
				return [];
			}
			const text = withoutSecrets(bodyText, secrets);
			return [{ id, author, createdAt, editor, lastEditedAt, ...excerpt(text), redacted: text !== bodyText }];
		});
		const omitted = page.total - comments.length;
		const complete = !omitted && comments.every((comment) => !comment.truncated && !comment.redacted);
		const result = JSON.stringify({ ...scope, complete, omitted, comments });
		if (Buffer.byteLength(result) > MOST_BYTES) {
			throw Error("Landing discussion exceeds the evidence budget");
		}
		return result;
	} catch {
		return JSON.stringify({ ...scope, ...unavailable });
	}
}
