import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createLock, type LockOfARun } from "../github/claim.ts";
import { type LockWorld, lockWorld } from "./lock-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

async function observeLock(
	remote: LockWorld,
	machine: string,
	expected: LockOfARun,
	cut?: { effect: string; afterSend: boolean },
) {
	const folder = mkdtempSync(join(remote.base, "observer-"));
	const child = fork(new URL("./start-observer.ts", import.meta.url), [remote.remote, folder, machine], {
		serialization: "advanced",
		timeout: 30000,
	});
	const exit = once(child, "exit");
	const message = async () => {
		const got = await Promise.race([once(child, "message"), exit]);
		assert.ok(got[0] && typeof got[0] === "object", "observer exited before reporting");
		return got[0];
	};
	try {
		assert.deepEqual(await message(), expected);
		if (!cut) {
			child.send("observe-only");
			assert.deepEqual(await exit, [0, null]);
			return;
		}
		if (cut.afterSend) {
			const sent = message();
			child.send(cut.effect);
			assert.deepEqual(await sent, { sha: expected.sha, intent: cut.effect });
		}
		assert.ok(child.kill("SIGKILL"));
		assert.deepEqual(await exit, [null, "SIGKILL"]);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
			await exit;
		}
	}
}

for (const [role, effect] of [
	["builder", "remove-hold"],
	["builder", "launch"],
	["reviewer", "launch"],
] as const) {
	test(
		`${role} ${effect}: same expired Git claim before send and after a lost reply`,
		TEST_THAT_STARTS_PROCESSES,
		async (t) => {
			const remote = lockWorld(t);
			const data = { machine: "sender", role, run: `alpha-1-${role}-1`, expiresAt: 1000, sawUpTo: 1 };
			const result = createLock(remote.placeOf(data.machine), 1, data);
			assert.equal(result.lock, "written");
			const lock = { issue: 1, attempt: 1, data, sha: result.sha };
			for (const afterSend of [false, true]) {
				await observeLock(remote, data.machine, lock, { effect, afterSend });
				await observeLock(remote, "peer", lock);
				await observeLock(remote, data.machine, lock);
			}
		},
	);
}
