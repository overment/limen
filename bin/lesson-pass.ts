import { parseArgs } from "node:util";
import { parseJson, readObject, textIn } from "../github/api-json.ts";
import { readBranchTip } from "../github/pull-requests.ts";
import { REPOSITORY_NAME } from "../host/config.ts";
import { messageOf } from "../host/error-facts.ts";
import { execOf, succeeded } from "../host/exec.ts";
import { settleLessons } from "../host/guide-change.ts";
import { lessonPass, readerOfGuides } from "../host/lesson-pass.ts";
import { selectLessons } from "../host/lesson-selection.ts";

const USAGE =
	"Usage: node bin/lesson-pass.ts OWNER/REPO WRITER CLONE [--since 2026-12-18T00:00:00Z] [--judgment < judgment.json]";
const MOST_MS_OF_ONE_CALL = 10 * 60 * 1000;
const MOST_BYTES_OF_A_JUDGMENT = 256 * 1024;

async function judgmentFromInput(): Promise<unknown> {
	const parts: Buffer[] = [];
	let bytes = 0;
	for await (const part of process.stdin) {
		bytes += part.length;
		if (bytes > MOST_BYTES_OF_A_JUDGMENT) {
			throw new Error("The judgment is too large.");
		}
		parts.push(part);
	}
	return parseJson(Buffer.concat(parts).toString("utf8"), "The judgment");
}

async function main() {
	const options = { since: { type: "string" }, judgment: { type: "boolean" } } as const;
	const { values, positionals } = parseArgs({ options, allowPositionals: true });
	const [repository, markAuthor, folder, ...more] = positionals;
	if (!repository || !REPOSITORY_NAME.test(repository) || !markAuthor || !folder || more.length > 0) {
		throw new Error(USAGE);
	}
	const { since } = values;
	if (since !== undefined && Number.isNaN(Date.parse(since))) {
		throw new Error(USAGE);
	}
	const gh = execOf("gh", MOST_MS_OF_ONE_CALL);
	const git = execOf("git", MOST_MS_OF_ONE_CALL);
	const selection = selectLessons({ gh, repository, markAuthor, ...(since ? { since } : {}) });
	const branch = textIn(readObject(gh, `repos/${repository}`, repository), "default_branch", repository);
	const current = readBranchTip(gh, repository, branch);
	const fetchFromOrigin = (...refs: string[]) =>
		git({ argv: ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", ...refs], cwd: folder });
	succeeded(fetchFromOrigin(branch), `the fetch of ${branch}`);
	const pulls = selection.chosen.flatMap(({ change }) => ("pullRequest" in change ? [change.pullRequest] : []));
	if (pulls.length > 0) {
		fetchFromOrigin(...new Set(pulls.map((number) => `refs/pull/${number}/head`)));
	}
	const place = { git, folder, current };
	const pass = lessonPass(selection, place);
	const answer =
		values.judgment && pass.kind === "look"
			? settleLessons(pass.packet, await judgmentFromInput(), readerOfGuides(place))
			: pass;
	console.log(JSON.stringify(answer, null, 2));
}

try {
	await main();
} catch (error) {
	console.error(messageOf(error));
	process.exitCode = 1;
}
