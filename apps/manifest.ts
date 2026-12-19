import { LOOPBACK } from "./loopback.ts";

export const APP_ROLES = ["builder", "reviewer"] as const;
export type AppRole = (typeof APP_ROLES)[number];

type Access = "read" | "write";
type AllowedPermission = "contents" | "issues" | "pull_requests" | "metadata" | "checks" | "statuses";
type Permissions = Readonly<Record<AllowedPermission, Access>>;

const PERMISSIONS_OF: Readonly<Record<AppRole, Permissions>> = {
	builder: {
		contents: "write",
		issues: "write",
		pull_requests: "write",
		metadata: "read",
		checks: "read",
		statuses: "read",
	},
	reviewer: {
		contents: "write",
		issues: "read",
		pull_requests: "write",
		metadata: "read",
		checks: "read",
		statuses: "read",
	},
};

export type AppManifest = {
	readonly name: string;
	readonly url: string;
	readonly description: string;
	readonly public: false;
	readonly redirect_url: string;
	readonly hook_attributes: { readonly url: string; readonly active: false };
	readonly default_permissions: Permissions;
	readonly default_events: readonly string[];
};

type ManifestChoices = {
	readonly owner: string;
	readonly port: number;
	readonly github?: string;
};

export const GITHUB = "https://github.com";
export const CALLBACK_PATH = "/callback";

export const appName = (role: AppRole, owner: string) => `limen-${role}-${owner}`;
const homepageOf = (choices: ManifestChoices) => `${choices.github ?? GITHUB}/${choices.owner}`;

export function appManifest(role: AppRole, choices: ManifestChoices): AppManifest {
	const homepage = homepageOf(choices);
	return {
		name: appName(role, choices.owner),
		url: homepage,
		description: `The ${role} of Limen for ${choices.owner}.`,
		public: false,
		redirect_url: `http://${LOOPBACK}:${choices.port}${CALLBACK_PATH}`,
		hook_attributes: { url: homepage, active: false },
		default_permissions: PERMISSIONS_OF[role],
		default_events: [],
	};
}

export type FlowPlace = {
	readonly owner: string;
	readonly organization?: string;
	readonly github: string;
	readonly api: string;
	readonly appsFile: string;
};

const accountPathOf = (place: FlowPlace) =>
	place.organization ? `/organizations/${encodeURIComponent(place.organization)}` : "";

export const formTargetOf = (place: FlowPlace, state: string) =>
	`${place.github}${accountPathOf(place)}/settings/apps/new?state=${encodeURIComponent(state)}`;

export const settingsLinkOf = (place: FlowPlace, slug: string) =>
	`${place.github}${accountPathOf(place)}/settings/apps/${encodeURIComponent(slug)}`;

export const installLinkOf = (github: string, slug: string) =>
	`${github}/apps/${encodeURIComponent(slug)}/installations/new`;
