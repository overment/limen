import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

const INSTALLS = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];
let found: string | undefined;

/**
 * The `git` binary as an absolute path, found once for each process: the first executable `git` on `PATH`, which is
 * the one a start by name runs; else a usual install path; else the bare name, whose start then fails with ENOENT.
 * Node searches `PATH` again at each start by name, and with a long `PATH` that costs about 80 ms on macOS (F977).
 */
export function gitBinary(): string {
	found ??=
		[
			...(process.env.PATH ?? "")
				.split(delimiter)
				.filter((dir) => isAbsolute(dir))
				.map((dir) => join(dir, "git")),
			...INSTALLS,
		].find(executable) ?? "git";
	return found;
}

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}
