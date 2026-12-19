import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForTheLockOfTheLocalCopy } from "../host/lock-file.ts";

const [source, file] = process.argv.slice(2);
assert.ok(source && file);
const lock = waitForTheLockOfTheLocalCopy(source, 0);
if (typeof lock === "string") {
	assert.ok(lock.startsWith(`process ${process.ppid} held its lock `));
	console.log("busy");
} else {
	try {
		writeFileSync(join(source, file), "changed");
		console.log("written");
	} finally {
		lock.release();
	}
}
