import assert from "node:assert/strict";
import { once } from "node:events";
import { openLocks, readLocks } from "../github/claim.ts";
import { execOf } from "../host/exec.ts";
import { identityOf } from "./lock-world.ts";

const [remote, folder, machine] = process.argv.slice(2);
assert.ok(remote && folder && machine && process.send);
const place = openLocks({ git: execOf("git"), remote, folder, identity: identityOf(machine) });
const { locks, bad } = readLocks(place);
const [lock] = locks;
assert.ok(lock && locks.length === 1 && !bad.length);
const request = once(process, "message");
process.send(lock);
const [intent] = await request;
if (intent !== "observe-only") {
	const reply = once(process, "message");
	process.send({ sha: lock.sha, intent });
	await reply;
}
process.disconnect();
