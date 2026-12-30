import { homedir, hostname, tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { GITHUB_API } from "../apps/api.ts";
import { fileStore } from "../apps/file-store.ts";
import { messageOf } from "../host/error-facts.ts";
import { execOf } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { releasePaths } from "../host/release-path.ts";
import { sleepOrStop } from "../host/watch-wake.ts";
import { readConfig } from "../machine/reading.ts";
import { updateSystemService } from "../machine/system-update.ts";
import { publicUpdate } from "../machine/update-public.ts";
import { packageFacts } from "./parts.ts";
import { systemPlan } from "./update-system.ts";

function workerFacts() {
	const uid = process.getuid?.();
	if (!uid) {
		throw new Error("The update worker must not run as root.");
	}
	const home = homedir();
	const environment = process.env;
	const { keys } = limenPlacesOf({ home, environment });
	const copy = releasePaths({ home, environment }).anchor;
	const { version, engines } = packageFacts(copy);
	const facts = {
		copy,
		version,
		engines,
		uid,
		home,
		environment,
		store: () => fileStore({ folder: keys, uid }),
		api: GITHUB_API,
		tempFolder: tmpdir(),
		nodePath: process.execPath,
		nodeVersion: process.versions.node,
		platform: process.platform,
		hostName: hostname(),
		program: execOf,
		now: () => performance.now(),
		sleep: sleepOrStop,
	};
	const read = readConfig(facts);
	if (read.kind !== "read") {
		throw new Error(read.reason);
	}
	return { ...facts, runsFolder: read.config.runsFolder };
}

const replies = createInterface({ input: process.stdin });
const interrupt = new AbortController();
replies.on("line", (line) => {
	if (line === "cancel") {
		interrupt.abort();
	}
});
replies.on("close", () => interrupt.abort());
const answers = replies[Symbol.asyncIterator]();
async function service(request: string) {
	console.log(request);
	let answer = await answers.next();
	while (!answer.done && answer.value === "cancel") {
		answer = await answers.next();
	}
	if (answer.done || !/^\d+$/.test(answer.value)) {
		throw new Error(`Cannot confirm system service ${request}.`);
	}
	return Number(answer.value);
}

try {
	const { unit, pin, yes, anonymous } = systemPlan(process.argv.slice(2));
	const facts = { ...workerFacts(), pin };
	const source = anonymous ? publicUpdate(facts, pin) : facts;
	const controls = { unit, service, tell: console.error, interrupt: interrupt.signal };
	process.exitCode = await updateSystemService(source, controls, !!yes);
} catch (error) {
	console.error(messageOf(error));
	process.exitCode = 1;
} finally {
	replies.close();
}
