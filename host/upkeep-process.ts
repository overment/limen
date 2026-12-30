import { spawn } from "node:child_process";
import { join } from "node:path";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { firstLineOf } from "./exec.ts";
import { withoutLangfuseVariables } from "./limen-home.ts";

export type PassRequest = {
	readonly repository: string;
	readonly markAuthor: string;
	readonly folder: string;
	readonly localCopy: string;
	readonly cloneUrl: string;
	readonly since: string;
	readonly environment: Readonly<Record<string, string>>;
};
export type StartPass = (request: PassRequest, stop: AbortSignal) => Promise<string>;

const PROGRAM_OF_A_PASS = join(import.meta.dirname, "..", "bin", "upkeep-pass.ts");
const MOST_MS_OF_A_PASS = 15 * 60 * 1000;

export const startPassInItsOwnProcess: StartPass = (request, stop) => {
	const { repository, markAuthor, folder, localCopy, cloneUrl, since, environment } = request;
	const child = spawn(
		process.execPath,
		[PROGRAM_OF_A_PASS, repository, markAuthor, folder, localCopy, cloneUrl, since],
		{
			env: withoutLangfuseVariables({ ...withoutLocalGitVariables(), ...environment }),
			stdio: ["ignore", "pipe", "pipe"],
			timeout: MOST_MS_OF_A_PASS,
			signal: stop,
		},
	);
	const written: Buffer[] = [];
	const said: Buffer[] = [];
	child.stdout.on("data", (part: Buffer) => written.push(part));
	child.stderr.on("data", (part: Buffer) => said.push(part));
	return new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (exit) => {
			if (exit === 0) {
				resolve(Buffer.concat(written).toString("utf8"));
				return;
			}
			const lastLines = Buffer.concat(said).toString("utf8").trim().split("\n").at(-1) ?? "";
			reject(new Error(`the pass ended with exit code ${exit}: ${firstLineOf(lastLines)}`));
		});
	});
};
