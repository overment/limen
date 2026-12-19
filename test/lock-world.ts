import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { type LockData, type LockPlace, openLocks } from "../github/claim.ts";
import { type Call, type Exec, execOf, succeeded } from "../host/exec.ts";

export type LockWorld = {
	readonly base: string;
	readonly remote: string;
	readonly calls: Call[];
	readonly placeOf: (machine: string, git?: Exec) => LockPlace;
	readonly inTheRemote: (argv: readonly string[], stdin?: string) => string;
	readonly referencesOfTheRemote: () => string;
	readonly hookOfTheRemote: (name: string, script: string) => void;
};

const git = execOf("git");
const IDENTITY_IN_THE_REMOTE = {
	GIT_AUTHOR_NAME: "a person",
	GIT_AUTHOR_EMAIL: "person@limen.invalid",
	GIT_COMMITTER_NAME: "a person",
	GIT_COMMITTER_EMAIL: "person@limen.invalid",
};

export const identityOf = (machine: string) => ({ name: machine, email: `${machine}@limen.invalid` });

export const lockOf = (machine: string, expiresAt: number, issue = 5): LockData => ({
	machine,
	run: `alpha-${issue}-builder-1`,
	role: "builder",
	expiresAt,
	sawUpTo: 0,
});

export function lockWorld(t: TestContext): LockWorld {
	const base = mkdtempSync(join(tmpdir(), "limen-lock-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const remote = join(base, "remote.git");
	succeeded(git({ argv: ["init", "--quiet", "--bare", remote] }), "git init");
	const calls: Call[] = [];
	const recorded: Exec = (call) => {
		calls.push(call);
		return git(call);
	};
	const inTheRemote = (argv: readonly string[], stdin?: string) => {
		const call = { argv, cwd: remote, environment: IDENTITY_IN_THE_REMOTE, ...(stdin === undefined ? {} : { stdin }) };
		return succeeded(git(call), `git ${argv[0]}`).trim();
	};
	return {
		base,
		remote,
		calls,
		placeOf: (machine, gitOfTheMachine = recorded) =>
			openLocks({
				git: gitOfTheMachine,
				remote,
				folder: join(base, `locks-of-${machine}`),
				identity: identityOf(machine),
			}),
		inTheRemote,
		referencesOfTheRemote: () => inTheRemote(["for-each-ref", "--format=%(objectname) %(refname)"]),
		hookOfTheRemote: (name, script) => {
			writeFileSync(join(remote, "hooks", name), `#!/bin/sh\n${script}\n`);
			chmodSync(join(remote, "hooks", name), 0o755);
		},
	};
}
