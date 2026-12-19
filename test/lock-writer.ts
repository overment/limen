import { createLock, moveLock, openLocks } from "../github/claim.ts";
import { execOf } from "../host/exec.ts";

const [remote = "", folder = "", machine = "", issue = "", expected = ""] = process.argv.slice(2);

const identity = { name: machine, email: `${machine}@limen.invalid` };
const place = openLocks({ git: execOf("git"), remote, folder, identity });
const data = {
	machine,
	run: `alpha-${issue}-builder-1`,
	role: "builder",
	expiresAt: 1_800_000_000_000,
	sawUpTo: 0,
} as const;
const written =
	expected === "" ? createLock(place, Number(issue), data) : moveLock(place, Number(issue), expected, data);
console.log(JSON.stringify(written));
