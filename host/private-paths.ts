export const MOST_OUTPUTS = 16;
export const MOST_PRIVATE_FILES = 256;
export const MOST_PRIVATE_BYTES = 8 * 1024 * 1024;
const MOST_PATH_BYTES = 256;
const COMPONENT = /^[a-zA-Z0-9._@-]+$/;

export function inputPath(value: unknown): value is string {
	if (typeof value !== "string" || value.length > MOST_PATH_BYTES) {
		return false;
	}
	return value.split("/").every((part) => COMPONENT.test(part) && !part.endsWith(".") && part.toLowerCase() !== ".git");
}

export function distinctInputPaths(paths: readonly string[]) {
	const names = new Map<string, string>();
	for (const path of paths) {
		if (!inputPath(path)) {
			return false;
		}
		const parts = path.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const prefix = parts.slice(0, i).join("/");
			const key = prefix.toLowerCase();
			const previous = names.get(key);
			const folder = i < parts.length;
			if (previous !== undefined && (!folder || previous !== `${prefix}/`)) {
				return false;
			}
			names.set(key, folder ? `${prefix}/` : prefix);
		}
	}
	return true;
}
