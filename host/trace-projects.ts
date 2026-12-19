import { withoutSecrets } from "../github/without-secrets.ts";

export type TraceProjects = Readonly<Record<string, string>>;

const MOST_SLUG_CHARS = 48;

export const isProjectSlug = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length <= MOST_SLUG_CHARS &&
	/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) &&
	withoutSecrets(value) === value;

export function traceProjectsOf(value: unknown, repositories: readonly string[]): TraceProjects {
	if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) {
		throw new Error('the field "traceProjects" must map listed repositories to project slugs');
	}
	const listed = new Set(repositories.map((name) => name.toLowerCase()));
	const projects: Record<string, string> = {};
	for (const [index, [name, slug]] of Object.entries(value).entries()) {
		const field = `the field "traceProjects" entry ${index + 1}`;
		const key = name.toLowerCase();
		const dot = name.split("/").some((part) => part === "." || part === "..");
		if (!listed.has(key) || !/^[\x20-\x7e]+$/.test(name) || dot) {
			throw new Error(`${field} must name a full repository listed in "repositories"`);
		}
		if (Object.hasOwn(projects, key)) {
			throw new Error(`${field} repeats a repository`);
		}
		if (!isProjectSlug(slug)) {
			throw new Error(`${field} needs a non-secret lowercase slug of at most ${MOST_SLUG_CHARS} characters`);
		}
		projects[key] = slug;
	}
	return projects;
}
