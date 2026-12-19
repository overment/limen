import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isRecord } from "./api.ts";
import { APP_ROLES, type AppRole } from "./manifest.ts";

const OWNER_ONLY_FOLDER = 0o700;

export type StoredApp = { readonly role: AppRole; readonly id: number; readonly slug: string; readonly name: string };
type StoredApps = Partial<Record<AppRole, StoredApp>>;

function storedAppOf(role: AppRole, entry: unknown): StoredApp | undefined {
	if (!isRecord(entry)) {
		return undefined;
	}
	const { id, slug, name } = entry;
	if (typeof id !== "number" || typeof slug !== "string" || typeof name !== "string") {
		return undefined;
	}
	return { role, id, slug, name };
}

function parsedFile(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

export function readStoredApps(file: string): StoredApps {
	if (!existsSync(file)) {
		return {};
	}
	const content = parsedFile(file);
	if (!isRecord(content)) {
		throw new Error(`${file} is not in the form that Limen writes.`);
	}
	const apps: StoredApps = {};
	for (const role of APP_ROLES.filter((each) => each in content)) {
		const app = storedAppOf(role, content[role]);
		if (!app) {
			throw new Error(`${file}: the entry ${role} is not in the form that Limen writes.`);
		}
		apps[role] = app;
	}
	return apps;
}

export function storeApp(file: string, app: StoredApp): void {
	const apps = { ...readStoredApps(file), [app.role]: app };
	const content = Object.fromEntries(
		APP_ROLES.flatMap((role) => {
			const each = apps[role];
			return each ? [[role, { id: each.id, slug: each.slug, name: each.name }]] : [];
		}),
	);
	mkdirSync(dirname(file), { recursive: true, mode: OWNER_ONLY_FOLDER });
	const unfinished = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
	writeFileSync(unfinished, `${JSON.stringify(content, null, "\t")}\n`);
	renameSync(unfinished, file);
}
