import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NEEDS_OWNER_LABEL } from "../github/names.ts";
import { commandWorld } from "./command-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const RUN = "alpha-7-builder-1";
const EXECUTABLE = 0o755;
const REFUSAL_OF_GITHUB =
	"refusing to allow a GitHub App to create or update workflow .github/workflows/ci.yml without workflows permission";
const HOOK_THAT_REFUSES_A_BRANCH_AS_GITHUB_DOES = [
	"#!/bin/sh",
	"while read -r old new reference; do",
	'	case "$reference" in',
	`		refs/heads/*) echo "${REFUSAL_OF_GITHUB}" >&2; exit 1 ;;`,
	"	esac",
	"done",
	"exit 0",
	"",
].join("\n");

test(
	"a push that GitHub refuses for a workflow file stops the publication with the sentence that Limen cannot change workflow files by design",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run } = commandWorld();
		mkdirSync(join(world.bare, "hooks"), { recursive: true });
		writeFileSync(join(world.bare, "hooks", "pre-receive"), HOOK_THAT_REFUSES_A_BRANCH_AS_GITHUB_DOES, {
			mode: EXECUTABLE,
		});
		assert.equal(await run(), 0);
		const said = lines.join("\n");
		const ended = lines.find((line) => line.startsWith(`ended ${RUN}: ready, but the push of the branch failed: `));
		assert.ok(ended?.includes(REFUSAL_OF_GITHUB), said);
		const comments = world.github.comments.filter((comment) => comment.issue === 7).map((comment) => comment.body);
		const stop = comments.find((body) => body.startsWith("GitHub refused the push")) ?? "";
		assert.match(stop, /Limen's apps can't edit workflows by design\./, comments.join("\n\n"));
		assert.match(stop, /Please apply the workflow change yourself or drop it\./);
		assert.ok(stop.includes(REFUSAL_OF_GITHUB), stop);
		assert.ok(world.github.issues.get(7)?.labels.includes(NEEDS_OWNER_LABEL));
		assert.equal(world.github.pullRequests.length, 0);
	},
);
