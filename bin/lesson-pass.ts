import { parseArgs } from "node:util";
import { parseJson } from "../github/api-json.ts";
import { REPOSITORY_NAME } from "../host/config.ts";
import { messageOf } from "../host/error-facts.ts";
import { execOf } from "../host/exec.ts";
import { settleLessons } from "../host/guide-change.ts";
import { readerOfGuides } from "../host/lesson-pass.ts";
import { readLessonPass } from "../host/lesson-read.ts";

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
	const { pass, place } = readLessonPass({ gh, git, repository, markAuthor, folder, ...(since ? { since } : {}) });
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
