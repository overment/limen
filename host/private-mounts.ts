import { distinctInputPaths, MOST_OUTPUTS } from "./private-paths.ts";

export type PrivateMounts = {
	readonly outputs: readonly string[];
	readonly workspaceLinks: readonly { readonly path: string; readonly target: string }[];
};

function parentsOf(outputs: readonly string[]) {
	const parents = new Set<string>();
	for (const output of outputs) {
		const parts = output.split("/");
		for (let i = 1; i < parts.length; i++) {
			parents.add(parts.slice(0, i).join("/"));
		}
	}
	return parents;
}

const MOST_WORKSPACE_LINKS = 64;

export function mountInventory(plan: PrivateMounts) {
	if (!Array.isArray(plan.outputs) || !plan.outputs.length || plan.outputs.length > MOST_OUTPUTS) {
		throw Error("Invalid private mounts");
	}
	if (!distinctInputPaths(plan.outputs)) {
		throw Error("Invalid private mounts");
	}
	const outputs = plan.outputs.toSorted();
	const parents = parentsOf(outputs);
	const roots = new Set(outputs);
	const waiting = new Set(outputs);
	const within = (name: string) => outputs.find((output) => name.startsWith(`${output}/`));
	const links = plan.workspaceLinks;
	if (
		!Array.isArray(links) ||
		links.length > MOST_WORKSPACE_LINKS ||
		!distinctInputPaths(links.map((link) => link.path))
	) {
		throw Error("Invalid workspace link inventory");
	}
	const allowed = new Map<string, string>();
	for (const { path, target } of links) {
		if (!within(path) || !parents.has(target)) {
			throw Error("Invalid workspace link");
		}
		allowed.set(path, target);
	}
	const header = JSON.stringify(["mounted-v1", outputs, [...allowed].sort(([a], [b]) => (a < b ? -1 : 1))]);
	function entry(name: string, directory: boolean, link?: string) {
		if (directory && (parents.has(name) || roots.has(name))) {
			return;
		}
		const output = within(name);
		if (!output) {
			throw Error("Unexpected entry outside private mounts");
		}
		if (!directory) {
			waiting.delete(output);
		}
		if (link !== undefined && parents.has(link)) {
			if (allowed.get(name) !== link) {
				throw Error("Unexpected private workspace link");
			}
			allowed.delete(name);
		}
	}
	function complete() {
		if (waiting.size || allowed.size) {
			throw Error("Missing private mount contents or workspace link");
		}
	}
	const boundary = (name: string) => roots.has(name) || parents.has(name);
	const includes = (name: string) => boundary(name) || within(name) !== undefined;
	return { header, entry, complete, boundary, includes, parents, outputs };
}
