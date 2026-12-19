import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createLock, type LockWrite, lockReference, NO_LOCK, readLocks } from "../github/claim.ts";
import { type LockWorld, lockOf, lockWorld } from "./lock-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const WRITER = join(import.meta.dirname, "lock-writer.ts");
const ISSUE = 5;
const SOON = 1_800_000_000_000;
const MACHINES = ["studio", "laptop"] as const;

const raceIn = (base: string) => join(base, "race");
const bothArrivedIn = (base: string) => join(base, "both-arrived");

function holdEachPushUntilBothArrived(world: LockWorld): void {
	const arrived = `ls '${world.base}' | grep -c '^arrived-'`;
	world.hookOfTheRemote(
		"pre-receive",
		[
			`test -e '${raceIn(world.base)}' || exit 0`,
			`touch '${world.base}'/arrived-$$`,
			"waits=0",
			`while test "$(${arrived})" -lt 2 && test $waits -lt 1200; do sleep 0.05; waits=$((waits + 1)); done`,
			`test "$(${arrived})" -lt 2 || touch '${bothArrivedIn(world.base)}'`,
		].join("\n"),
	);
}

function writeFromItsOwnProcess(world: LockWorld, machine: string, expected: string): Promise<LockWrite> {
	const argv = [WRITER, world.remote, join(world.base, `locks-of-${machine}`), machine, String(ISSUE), expected];
	const child = spawn(process.execPath, argv);
	return new Promise((resolve, reject) => {
		const said = { stdout: "", stderr: "" };
		child.stdout.on("data", (chunk) => {
			said.stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			said.stderr += String(chunk);
		});
		child.on("close", (status) =>
			status === 0 ? resolve(JSON.parse(said.stdout)) : reject(new Error(`exit ${status}: ${said.stderr}`)),
		);
	});
}

async function oneWinsAndOneIsRefused(world: LockWorld, expected: string): Promise<void> {
	writeFileSync(raceIn(world.base), "");
	const writes = await Promise.all(MACHINES.map((machine) => writeFromItsOwnProcess(world, machine, expected)));
	assert.ok(existsSync(bothArrivedIn(world.base)), "each push reached the remote before the remote moved the lock");
	const winner = writes.findIndex((write) => write.lock === "written");
	const [won, lost] = [writes[winner], writes[1 - winner]];
	assert.equal(won?.lock, "written", JSON.stringify(writes));
	const sha = won?.lock === "written" ? won.sha : NO_LOCK;
	assert.deepEqual(lost, { lock: "refused", held: sha });
	assert.equal(world.referencesOfTheRemote(), `${sha} ${lockReference(ISSUE)}`);
	const [lock] = readLocks(world.placeOf("reader")).locks;
	assert.equal(lock?.data.machine, MACHINES[winner]);
}

test(
	"two creates at the same time have one winner, and the other is refused with the sha of the winner",
	TEST_THAT_STARTS_PROCESSES,
	async (t) => {
		const world = lockWorld(t);
		holdEachPushUntilBothArrived(world);
		await oneWinsAndOneIsRefused(world, NO_LOCK);
	},
);

test(
	"two takeovers at the same time from the same sha have one winner, and the other is refused with its sha",
	TEST_THAT_STARTS_PROCESSES,
	async (t) => {
		const world = lockWorld(t);
		holdEachPushUntilBothArrived(world);
		const expired = createLock(world.placeOf("desk"), ISSUE, lockOf("desk", SOON));
		assert.equal(expired.lock, "written");
		await oneWinsAndOneIsRefused(world, expired.lock === "written" ? expired.sha : NO_LOCK);
	},
);
