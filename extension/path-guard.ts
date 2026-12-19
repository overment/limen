import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isReferenceHandle } from "./references.ts";
import { WORK_INDEX } from "./work-index.ts";

export type PathGuard = (path: string) => string;

export function realPathOf(path: string): string {
	const missing: string[] = [];
	let existing = resolve(path);
	while (!existsSync(existing) && dirname(existing) !== existing) {
		missing.unshift(basename(existing));
		existing = dirname(existing);
	}
	return join(realpathSync(existing), ...missing);
}

const isWithin = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);

export function guardOf(roots: readonly string[], tools: string, refused: readonly string[] = []): PathGuard {
	return (path) => {
		if (resolve(path) === WORK_INDEX || isReferenceHandle(resolve(path))) {
			throw new Error(`${path} is not available to ${tools} in this run.`);
		}
		const real = realPathOf(path);
		const refusedRoot = refused.find((root) => isWithin(real, root));
		if (refusedRoot !== undefined) {
			throw new Error(`${path} is in ${refusedRoot}, which ${tools} may not change in this run.`);
		}
		if (roots.some((root) => isWithin(real, root))) {
			return real;
		}
		const resolvesElsewhere = real === resolve(path) ? "" : ` It resolves to ${real}.`;
		throw new Error(
			`${path} is outside the folders that ${tools} may use in this run: ${roots.join(", ")}.${resolvesElsewhere}`,
		);
	};
}
