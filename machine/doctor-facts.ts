import { sep } from "node:path";
import type { SecretStore } from "../apps/file-store.ts";
import type { Exec } from "../host/exec.ts";

export type NodeFacts = { readonly nodeVersion: string; readonly engines: string };

export type DoctorFacts = NodeFacts & {
	readonly nodePath: string;
	readonly program: (binary: string) => Exec;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly store: () => SecretStore;
	readonly api: string;
	readonly hostName: string;
	readonly platform: string;
	readonly home: string;
	readonly runsFolder?: string | undefined;
};

export const shownPath = (path: string, home: string) =>
	home !== "" && path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
