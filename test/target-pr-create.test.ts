import assert from "node:assert/strict";
import { test } from "node:test";
import { RULE_FILE } from "../github/repository-rule.ts";
import type { Exec } from "../host/exec.ts";
import { watchCommand } from "../host/watch.ts";
import { BUILDER } from "./app-command-world.ts";
import { apiPathOf, failed, ok, runMarksOf, valueAfter } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { gitIn, pushCommit } from "./project-repository.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const target = "staging";
const changes = ["retry", "new default", "changed rule", "retargeted after creation", "retargeted after comment"];

for (const change of changes) {
	test(`an uncertain target PR creation: ${change}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, github, bare, stopTheEngines } = reviewWorld(api, "Add hello.txt");
		const rule = '{"review":"always","merge":"owner"}';
		const sha = pushCommit(bare, { [RULE_FILE]: rule }, target);
		github.repositoryFiles.set(`${RULE_FILE}?ref=${sha}`, rule);
		world.writeConfig({
			repositories: [ALPHA],
			targetBranches: { [ALPHA]: target },
			limits: TIMES_LONGER_THAN_A_TEST,
			engine: FAKE_MODEL,
		});
		const creates: string[] = [];
		const uncertainCreate: Exec = (call) => {
			creates.push(valueAfter(call.argv, "--base") ?? "");
			if (change === "changed rule") {
				const unsafe = '{"review":"never","merge":"ready"}';
				const next = pushCommit(bare, { [RULE_FILE]: unsafe }, "unsafe");
				gitIn(bare, "update-ref", `refs/heads/${target}`, next);
				github.repositoryFiles.set(`${RULE_FILE}?ref=${next}`, unsafe);
			}
			if (change.startsWith("retargeted") || creates.length === 2) {
				world.parts.gh(call);
				const pull = github.pullRequests[0];
				assert.ok(pull);
				if (change === "retargeted after creation") {
					pull.base = "main";
				}
			}
			return failed("HTTP 503");
		};
		const gh: Exec = (call) => {
			if (call.argv[0] === "pr" && call.argv[1] === "create") {
				return uncertainCreate(call);
			}
			const path = apiPathOf(call.argv);
			if (path === `repos/${ALPHA}`) {
				const production = creates.length && change === "new default" ? target : "main";
				return ok({ full_name: ALPHA, private: true, visibility: "private", default_branch: production });
			}
			const pull = github.pullRequests[0];
			if (change === "retargeted after comment" && pull?.comments.length && path === `repos/${ALPHA}/pulls/8`) {
				pull.base = "main";
			}
			return world.parts.gh(call);
		};
		world.afterEachTick.push(({ number }) => {
			if (github.comments.some((comment) => comment.issue === ISSUE) || number > 100) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await watchCommand([], { ...world.parts, gh }, world.controller.signal), 0);
			const recovered = change === "retry";
			assert.deepEqual(creates, recovered ? [target, target] : [target], world.lines.join("\n"));
			const commented = recovered || change === "retargeted after comment";
			assert.equal(github.pullRequests.flatMap((pull) => pull.comments).length, commented ? 1 : 0);
			const [end] = runMarksOf(github, ISSUE, BUILDER.login);
			assert.ok(end, world.lines.join("\n"));
			assert.equal(end.publicationFailed, recovered ? undefined : true);
			if (change === "changed rule") {
				assert.match(world.lines.join("\n"), /merge: owner/);
			}
			if (change === "new default") {
				assert.match(world.lines.join("\n"), /must not be the default branch/);
			}
			if (change.startsWith("retargeted")) {
				assert.match(world.lines.join("\n"), /non-default base/);
			}
		} finally {
			stopTheEngines();
		}
	});
}
