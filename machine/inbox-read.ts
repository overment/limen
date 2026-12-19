import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { botLoginOf } from "../apps/token.ts";
import { fieldsOf, labelNamesOf, numberIn, readObject, readPages, textIn } from "../github/api-json.ts";
import { inputKindOf } from "../github/comments.ts";
import { NEEDS_OWNER_LABEL, ROLE_PREFIX, readLabels, sameName } from "../github/names.ts";
import { PERMISSIONS, type Permission } from "../github/triggers.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import { type Exec, MOST_MS_OF_A_CALL_THAT_NAMES_NO_LIMIT } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { type CapacityFacts, localConfiguration } from "./capacity.ts";
import { confirmedInbox, type HeldIssue, INBOX_FRESHNESS_MS, type Observation } from "./decision-inbox.ts";
import type { DoctorFacts } from "./doctor-facts.ts";
import { inRunsRoot, smallText } from "./preview-tree.ts";
import { readOwnerToken, withToken } from "./read-identity.ts";
import { GH } from "./reading.ts";

type InboxFacts = CapacityFacts & Pick<DoctorFacts, "api">;
type Scope = {
	readonly repositories: readonly string[];
	readonly writer: string;
	readonly appId: number;
	readonly api: string;
};
const MOST_APP_BYTES = 64 * 1024;
const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

function permissions(gh: Exec, repository: string) {
	const known = new Map<string, Permission>();
	return (login: string) => {
		const prior = known.get(login);
		if (prior) {
			return prior;
		}
		const path = `repos/${repository}/collaborators/${login}/permission`;
		const row = readObject(gh, path, "permission");
		const permission = PERMISSIONS.find((value) => value === row.permission);
		if (!permission) {
			throw new Error("Unknown permission");
		}
		known.set(login, permission);
		return permission;
	};
}

function commentOf(value: unknown, issue: string, permissionOf: ReturnType<typeof permissions>, scope: Scope) {
	const fields = fieldsOf(value, "comment");
	const user = fieldsOf(fields.user, "author");
	const login = textIn(user, "login", "author");
	const created = textIn(fields, "created_at", "comment");
	const app = fields.performed_via_github_app;
	if (
		sameName(login, scope.writer) &&
		app !== undefined &&
		app !== null &&
		fieldsOf(app, "writer App").id !== scope.appId
	) {
		throw new Error("Question author changed");
	}
	if (
		!sameName(textIn(fields, "issue_url", "comment"), `${scope.api}/${issue}`) ||
		(user.type !== "Bot" && user.type !== "User") ||
		!/^[a-zA-Z0-9_-]+(?:\[bot\])?$/.test(login)
	) {
		throw new Error("Unknown comment source");
	}
	const at = Date.parse(created);
	const valid = Number.isFinite(at) && new Date(at).toISOString().replace(".000Z", "Z") === created;
	const comment = {
		id: numberIn(fields, "id", "comment"),
		body: textIn(fields, "body", "comment"),
		login,
		isBot: user.type === "Bot",
		at: valid ? at : Number.NaN,
	};
	return { ...comment, input: inputKindOf(comment, permissionOf) !== undefined };
}

function observe(gh: Exec, repository: string, observedAt: number, scope: Scope): Observation {
	const path = `repos/${repository}`;
	const repo = readObject(gh, path, "repository");
	const repositoryId = numberIn(repo, "id", "repository");
	if (
		repo.has_issues !== true ||
		!positive(repositoryId) ||
		!sameName(textIn(repo, "full_name", "repository"), repository)
	) {
		throw new Error("Repository identity changed");
	}
	const permissionOf = permissions(gh, repository);
	const list = `${path}/issues?state=open&labels=${NEEDS_OWNER_LABEL}&per_page=100`;
	const issues: HeldIssue[] = [];
	for (const value of readPages(gh, list, "held issues")) {
		const row = fieldsOf(value, "issue");
		const number = numberIn(row, "number", "issue");
		if ("pull_request" in row) {
			const pull = fieldsOf(row.pull_request, "pull request");
			if (!positive(number) || !sameName(textIn(pull, "url", "pull request"), `${scope.api}/${path}/pulls/${number}`)) {
				throw new Error("Unconfirmed pull request");
			}
			continue;
		}
		const labels = labelNamesOf(row);
		if (
			!positive(number) ||
			row.state !== "open" ||
			!readLabels(labels).needsOwner ||
			labels.some((label) => sameName(label, ROLE_PREFIX)) ||
			!sameName(textIn(row, "repository_url", "issue"), `${scope.api}/${path}`)
		) {
			throw new Error("Invalid held issue");
		}
		const issue = `${path}/issues/${number}`;
		const comments = readPages(gh, `${issue}/comments?per_page=100`, "comments").map((comment) =>
			commentOf(comment, issue, permissionOf, scope),
		);
		issues.push({
			id: numberIn(row, "id", "issue"),
			number,
			labels,
			commentCount: numberIn(row, "comments", "issue"),
			updatedAt: textIn(row, "updated_at", "issue"),
			comments,
		});
	}
	return { repository, repositoryId, observedAt, issues };
}

function loginOf(gh: Exec) {
	const user = readObject(gh, "user", "login");
	if (!positive(user.id) || user.type !== "User" || !user.login || typeof user.login !== "string") {
		throw new Error("Unknown login");
	}
	return { id: user.id, login: user.login };
}

const MOST_INBOX_CALLS = 1000;
const STALE = new Error("Stale inbox inventory");
const READ_LIMIT = new Error("Inbox read limit reached");
const isCollectionLimit = (error: unknown): error is Error => error === STALE || error === READ_LIMIT;

function boundedReads(gh: Exec, clock: () => number, started: number) {
	let last = started;
	let remaining = MOST_INBOX_CALLS;
	const now = () => {
		const at = clock();
		if (!positive(started) || !positive(at) || at < last || at - started >= INBOX_FRESHNESS_MS) {
			throw STALE;
		}
		last = at;
		return at;
	};
	const client: Exec = (call) => {
		const left = INBOX_FRESHNESS_MS - (now() - started);
		if (--remaining < 0) {
			throw READ_LIMIT;
		}
		try {
			return gh({ ...call, timeoutMs: Math.min(left, MOST_MS_OF_A_CALL_THAT_NAMES_NO_LIMIT) });
		} finally {
			now();
		}
	};
	return { client, now };
}

function inventory(gh: Exec, scope: Scope, now: () => number) {
	return scope.repositories.flatMap((repository) => {
		try {
			return [observe(gh, repository, now(), scope)];
		} catch (error) {
			if (isCollectionLimit(error)) {
				throw error;
			}
			return [];
		}
	});
}

async function scopeOf(local: InboxFacts) {
	const repositories = (await localConfiguration(local))?.repositories;
	if (
		!repositories ||
		repositories.some(
			(name) =>
				name.length > 160 ||
				withoutSecrets(name) !== name ||
				name.split("/").some((part) => part === "." || part === ".."),
		)
	) {
		return undefined;
	}
	const { appsFile } = limenPlacesOf(local);
	const { result, changed } = await inRunsRoot(dirname(appsFile), (parent) =>
		smallText(parent, basename(appsFile), MOST_APP_BYTES),
	);
	if (changed || result.text.includes("\uFFFD")) {
		return undefined;
	}
	const apps = fieldsOf(JSON.parse(result.text), "Apps");
	const builder = fieldsOf(apps.builder, "builder");
	const appId = numberIn(builder, "id", "builder");
	const slug = textIn(builder, "slug", "builder");
	if (!positive(appId) || !/^[a-zA-Z0-9_-]+$/.test(slug) || typeof builder.name !== "string") {
		return undefined;
	}
	return { repositories, writer: botLoginOf(slug), appId, api: local.api };
}

export async function inboxReport(local: InboxFacts, program: DoctorFacts["program"]) {
	const { environment } = local;
	const started = local.now();
	let problem = "Configuration or question author unavailable";
	let incompleteRepositories: number | null = null;
	const failure = () => ({ ...confirmedInbox([], "", [], [], started), incompleteRepositories, problem });
	try {
		const scope = await scopeOf(local);
		if (!scope) {
			return failure();
		}
		const { repositories, writer } = scope;
		incompleteRepositories = repositories.length;
		problem = "Existing GitHub login unavailable";
		if (environment.GH_HOST && environment.GH_HOST !== "github.com") {
			return failure();
		}
		const { client, now } = boundedReads(program(GH), local.now, started);
		const owner = readOwnerToken(environment, client);
		if (typeof owner === "string") {
			return failure();
		}
		const gh = withToken(client, owner.token);
		const login = loginOf(gh);
		const first = inventory(gh, scope, now);
		problem = "Configuration or identity changed";
		if (!isDeepStrictEqual(scope, await scopeOf(local)) || !isDeepStrictEqual(login, loginOf(gh))) {
			return failure();
		}
		const second = inventory(gh, scope, now);
		if (!isDeepStrictEqual(scope, await scopeOf(local))) {
			return failure();
		}
		return { ...confirmedInbox(repositories, writer, first, second, now()), problem: null };
	} catch (error) {
		if (isCollectionLimit(error)) {
			problem = error.message;
		}
		return failure();
	}
}
