import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_API } from "../apps/api.ts";
import { fileStore } from "../apps/file-store.ts";
import { terminalOf } from "../cli/terminal.ts";
import { buildOfTheCopy, cleanCommitOfTheCopy } from "../host/build.ts";
import { execOf } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { sleepOrStop, stopOnSignals } from "../host/watch-wake.ts";
import { dispatch } from "./dispatch.ts";
import { packageFacts } from "./parts.ts";

const print = (line: string) => console.log(line);
const limen = packageFacts(join(import.meta.dirname, ".."));
const UID_WHEN_THE_PLATFORM_HAS_NONE = -1;
const uid = process.getuid?.() ?? UID_WHEN_THE_PLATFORM_HAS_NONE;
const places = limenPlacesOf({ home: homedir(), environment: process.env });
const store = () => fileStore({ folder: places.keys, uid });
const VARIABLE_THAT_AN_SSH_SESSION_SETS = "SSH_CONNECTION";

process.exitCode = await dispatch(process.argv.slice(2), {
	terminal: terminalOf(process.stdout),
	watch: {
		gh: execOf("gh"),
		git: execOf("git"),
		environment: process.env,
		store,
		api: GITHUB_API,
		print,
		sleep: sleepOrStop,
		now: () => Date.now(),
		hostName: hostname(),
		platform: process.platform,
		get build() {
			return buildOfTheCopy(this.git, limen.folder);
		},
		get fullBuild() {
			return cleanCommitOfTheCopy(this.git, limen.folder);
		},
		home: homedir(),
	},
	apps: {
		ssh: process.env[VARIABLE_THAT_AN_SSH_SESSION_SETS] !== undefined,
		print,
		printError: (line) => console.error(line),
		store,
		appsFile: places.appsFile,
	},
	stopSignal: () => stopOnSignals(process),
	machine: { nodeVersion: process.versions.node, nodePath: process.execPath, engines: limen.engines, program: execOf },
	package: limen,
	tempFolder: tmpdir(),
	uid,
});
