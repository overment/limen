import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitCredentialOfTheToken, withTheTokenAsGitCredential } from "../host/github-token.ts";

test("real git asks no helper of the machine for github.com and gets the token of the call as its password, so a clone needs no login of gh", () => {
	const home = mkdtempSync(join(tmpdir(), "limen-credential-"));
	writeFileSync(
		join(home, ".gitconfig"),
		'[credential]\n\thelper = "!f() { echo username=machine; echo password=of-the-machine; }; f"\n',
	);
	const fill = (environment: Readonly<Record<string, string>>, host: string) =>
		spawnSync("git", ["credential", "fill"], {
			input: `protocol=https\nhost=${host}\n\n`,
			env: { PATH: process.env.PATH, HOME: home, GIT_TERMINAL_PROMPT: "0", ...environment },
			encoding: "utf8",
		}).stdout;
	const withTheToken = fill({ ...gitCredentialOfTheToken(), GH_TOKEN: "ghs_of-the-call" }, "github.com");
	assert.match(withTheToken, /^username=x-access-token$/m);
	assert.match(withTheToken, /^password=ghs_of-the-call$/m);
	assert.match(fill({}, "github.com"), /^password=of-the-machine$/m, "without it the helper of the machine answers");
	assert.match(fill({ ...gitCredentialOfTheToken(), GH_TOKEN: "x" }, "example.com"), /^password=of-the-machine$/m);
});

test("each git call of the host gets the helper of the token, and a call keeps its own variables", () => {
	const seen: (Readonly<Record<string, string>> | undefined)[] = [];
	const git = withTheTokenAsGitCredential((call) => {
		seen.push(call.environment);
		return { status: 0, stdout: "", stderr: "" };
	});
	git({ argv: ["push"], environment: { GH_TOKEN: "t" } });
	assert.equal(seen[0]?.GH_TOKEN, "t");
	assert.equal(seen[0]?.GIT_CONFIG_COUNT, "2");
	assert.equal(seen[0]?.GIT_CONFIG_KEY_1, "credential.https://github.com.helper");
});
