import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { restoreSeed } from "./dependency-seed.ts";

const [, script, operation, slot, scope, checkout, record] = process.argv;
const COPY = "--copy";
const deadline = performance.now() + 10_000;

function beforeDeadline() {
	if (performance.now() >= deadline) {
		throw Error("Dependency copy timed out");
	}
}

function restore() {
	if (slot && scope && checkout) {
		try {
			return restoreSeed({ slot, scope }, checkout, beforeDeadline);
		} catch {
			return "unavailable";
		}
	}
	return "unavailable";
}

if (operation === COPY && record) {
	writeFileSync(join(record, "dependency-copy"), `${restore()}\n`, { flag: "wx", mode: 0o600 });
} else if (script && process.argv.length === 6) {
	spawnSync(process.execPath, [script, COPY, ...process.argv.slice(2)], {
		timeout: 15_000,
		killSignal: "SIGKILL",
		stdio: "ignore",
	});
}
