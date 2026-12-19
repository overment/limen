export const PERMISSIONS = ["admin", "maintain", "write", "triage", "read", "none"] as const;
export type Permission = (typeof PERMISSIONS)[number];
export type Author = { readonly login: string; readonly permission: Permission };
type Trigger =
	| { readonly kind: "start"; readonly request: string }
	| { readonly kind: "comment"; readonly text: string }
	| { readonly kind: "none"; readonly reason: string };

const PERMISSIONS_THAT_MAY_WRITE: readonly Permission[] = ["admin", "maintain", "write"];
const START_REQUEST = /^\s*@limen\b[ \t]*(.*)$/im;

export const mayWrite = (permission: Permission) => PERMISSIONS_THAT_MAY_WRITE.includes(permission);

export function triggerOfComment(body: string, author: Author): Trigger {
	if (!mayWrite(author.permission)) {
		return { kind: "none", reason: `${author.login} has no write access` };
	}
	const request = START_REQUEST.exec(body);
	if (request) {
		return { kind: "start", request: (request[1] ?? "").trim() };
	}
	return { kind: "comment", text: body.trim() };
}
