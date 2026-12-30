import { type Answer, type Exec, succeeded } from "../host/exec.ts";
import type { InputKind } from "../loop/world.ts";
import {
	type Fields,
	fieldsOf,
	isAnApp,
	loginOf,
	numberIn,
	parseJson,
	readPages,
	textIn,
	textOrEmpty,
} from "./api-json.ts";
import { saysNotFound } from "./contents-api.ts";
import { sameName } from "./names.ts";
import { originOfDocument } from "./origin.ts";
import { runMarkOf } from "./run-mark.ts";
import { PERMISSIONS, type Permission, personAddressedBy, triggerOfComment } from "./triggers.ts";

export type CommentOnGitHub = {
	readonly id: number;
	readonly body: string;
	readonly at: number;
	readonly login: string;
	readonly isBot: boolean;
};
type PermissionOf = (login: string) => Permission;
type IsACollaborator = (login: string) => boolean;

export const timeOf = (fields: Fields, what: string) => Date.parse(textIn(fields, "created_at", what));

function commentFrom(value: unknown): CommentOnGitHub {
	const what = "a comment";
	const fields = fieldsOf(value, what);
	return {
		id: numberIn(fields, "id", what),
		body: textOrEmpty(fields, "body"),
		at: timeOf(fields, what),
		login: loginOf(fields.user, "the author of a comment"),
		isBot: isAnApp(fields.user, "the author of a comment"),
	};
}

export function readComments(gh: Exec, repository: string, issue: number): CommentOnGitHub[] {
	return readPages(gh, `repos/${repository}/issues/${issue}/comments`, "the comment read").map(commentFrom);
}

export type CommentOfAnIssue = CommentOnGitHub & { readonly issue: number };

const numberAtTheEndOfTheUrl = (url: string) => Number(url.split("/").at(-1));

export function readCommentsOfEveryIssue(gh: Exec, repository: string, since?: string): CommentOfAnIssue[] {
	const from = since === undefined ? "" : `&since=${encodeURIComponent(since)}`;
	const path = `repos/${repository}/issues/comments?per_page=100${from}`;
	return readPages(gh, path, "the comments of the repository").map((value) => ({
		...commentFrom(value),
		issue: numberAtTheEndOfTheUrl(textIn(fieldsOf(value, "a comment"), "issue_url", "a comment")),
	}));
}

export const originByTheWriter = (comment: CommentOnGitHub, writer: string) =>
	sameName(comment.login, writer) ? originOfDocument(comment.body) : undefined;
export const commentOfARun = (comments: readonly CommentOnGitHub[], writer: string, run: string) =>
	comments.find((comment) => originByTheWriter(comment, writer)?.run === run);

const isWrittenByCode = (body: string) => runMarkOf(body) !== undefined || originOfDocument(body) !== undefined;

export function inputKindOf(
	comment: CommentOnGitHub,
	permissionOf: PermissionOf,
	isACollaborator: IsACollaborator,
): InputKind | undefined {
	if (comment.isBot || isWrittenByCode(comment.body)) {
		return undefined;
	}
	const author = { login: comment.login, permission: permissionOf(comment.login) };
	const trigger = triggerOfComment(comment.body, author);
	if (trigger.kind === "start") {
		return "request";
	}
	const addressed = personAddressedBy(comment.body);
	const isForAnotherPerson = trigger.kind === "comment" && addressed !== undefined && isACollaborator(addressed);
	return trigger.kind === "comment" && !isForAnotherPerson ? "comment" : undefined;
}

function permissionIn(answer: Answer): Permission {
	const fields = fieldsOf(parseJson(succeeded(answer, "the permission lookup"), "a permission"), "a permission");
	return PERMISSIONS.find((candidate) => candidate === fields.permission) ?? "none";
}

const readOfThePermission = (repository: string, login: string) => [
	"api",
	`repos/${repository}/collaborators/${login}/permission`,
];

export function collaboratorsLookedUpOnce(gh: Exec, repository: string): IsACollaborator {
	const known = new Map<string, boolean>();
	return (name) => {
		const login = name.toLowerCase();
		const already = known.get(login);
		if (already !== undefined) {
			return already;
		}
		const answer = gh({ argv: ["api", `repos/${repository}/collaborators/${login}`] });
		const collaborates = !saysNotFound(answer);
		if (collaborates) {
			succeeded(answer, "the lookup of a mentioned person");
		}
		known.set(login, collaborates);
		return collaborates;
	};
}

export function permissionsLookedUpOnce(gh: Exec, repository: string): PermissionOf {
	const known = new Map<string, Permission>();
	return (login) => {
		const already = known.get(login);
		if (already) {
			return already;
		}
		const permission = permissionIn(gh({ argv: readOfThePermission(repository, login) }));
		known.set(login, permission);
		return permission;
	};
}
