import assert from "node:assert/strict";
import { existsSync, writeSync } from "node:fs";
import { join } from "node:path";
import { execOf } from "../host/exec.ts";
import { stagePrivateCopy } from "../host/private-copy.ts";

const [checkout, source, output, fingerprint, cut, first, last] = process.argv.slice(2);
assert.ok(checkout && source && output && fingerprint && first && last);
assert.ok(cut === "partial" || cut === "verified");
const destination = join(checkout, output);
const copy = { git: execOf("git"), checkout, source, output, fingerprint, key: "fixture" };

function interrupt() {
	writeSync(1, String(cut));
	process.kill(process.pid, "SIGKILL");
}

const stage = stagePrivateCopy(copy, () => {
	if (cut === "partial" && existsSync(join(destination, first))) {
		assert.equal(existsSync(join(destination, last)), false);
		interrupt();
	}
});
assert.equal(cut, "verified");
stage.verify();
interrupt();
