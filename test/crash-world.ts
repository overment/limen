import type { Exec } from "../host/exec.ts";
import { watchCommand } from "../host/watch.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import type { FakeGitHub } from "./fake-gh.ts";
import { withoutItsTime } from "./log-lines.ts";
import { pause } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { stopTheLiveEnginesIn, type watchWorld } from "./watch-world.ts";

type World = ReturnType<typeof watchWorld>;
const MACHINE_THAT_STOPS = "the machine stopped here";
export const LONGER_THAN_THE_LEASE_MS = 3 * 3_600_000;

const gitBeforeTheStop = new WeakMap<World, Exec>();

export function stopTheMachineAfter(world: World, github: FakeGitHub, written: () => boolean): void {
	let stopped = false;
	const gitOfTheMachine = world.parts.git;
	gitBeforeTheStop.set(world, gitOfTheMachine);
	github.failWhen = () => {
		stopped ||= written();
		return stopped ? MACHINE_THAT_STOPS : undefined;
	};
	const git: Exec = (call) => {
		stopped ||= written();
		return stopped ? { status: 128, stdout: "", stderr: `${MACHINE_THAT_STOPS}\n` } : gitOfTheMachine(call);
	};
	Object.assign(world.parts, { git });
	world.afterEachTick.push(() => {
		if (stopped) {
			world.controller.abort();
		}
	});
}

function theMachinesWorkAgain(world: World, github: FakeGitHub): void {
	github.failWhen = () => undefined;
	Object.assign(world.parts, { git: gitBeforeTheStop.get(world) ?? world.parts.git });
}

type StopAfter = number | (() => Promise<void>);

function sleepUntilStop(controller: AbortController, stopAfter: StopAfter) {
	let slept = 0;
	return async () => {
		if (typeof stopAfter === "function") {
			await stopAfter();
			controller.abort();
			return;
		}
		slept += 1;
		if (slept >= stopAfter) {
			controller.abort();
		}
		await pause(0);
	};
}

export function theSameMachineAgain(world: World, github: FakeGitHub, stopAfter: StopAfter) {
	theMachinesWorkAgain(world, github);
	const controller = new AbortController();
	const lines: string[] = [];
	const parts: WatchParts = {
		...world.parts,
		print: (line) => lines.push(withoutItsTime(line)),
		sleep: sleepUntilStop(controller, stopAfter),
	};
	return { lines, watch: () => watchCommand([], parts, controller.signal) };
}

export function anotherMachine(world: World, github: FakeGitHub, stopAfter: StopAfter) {
	theMachinesWorkAgain(world, github);
	const runsRoot = tempFolderOfATest("limen-another-machine-", stopTheLiveEnginesIn);
	const controller = new AbortController();
	const lines: string[] = [];
	const clockOfTheFirst = world.parts.now;
	const now = () => clockOfTheFirst() + LONGER_THAN_THE_LEASE_MS;
	Object.assign(world.parts, { now });
	const parts: WatchParts = {
		...world.parts,
		environment: { ...world.parts.environment, LIMEN_RUNS_DIR: runsRoot },
		hostName: "laptop.local",
		print: (line) => lines.push(withoutItsTime(line)),
		now,
		sleep: sleepUntilStop(controller, stopAfter),
	};
	return { runsRoot, lines, watch: () => watchCommand([], parts, controller.signal) };
}
