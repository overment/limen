import { existsSync, renameSync, rmSync } from "node:fs";
import { loadTemplates } from "../github/templates.ts";
import { messageOf } from "../host/error-facts.ts";
import { execOf } from "../host/exec.ts";
import { withTheTokenAsGitCredential } from "../host/github-token.ts";
import { readLessonPass } from "../host/lesson-read.ts";
import { upkeepDraftsOf } from "../host/upkeep-topics.ts";
import { cloneOf } from "../host/workspace.ts";

const USAGE = "Usage: node bin/upkeep-pass.ts OWNER/REPO WRITER CLONE LOCAL_COPY CLONE_URL SINCE";
const MOST_MS_OF_ONE_CALL = 10 * 60 * 1000;
const FOLDER_OF_A_CLONE_THAT_DID_NOT_END = ".new";

const gh = execOf("gh", MOST_MS_OF_ONE_CALL);
const git = withTheTokenAsGitCredential(execOf("git", MOST_MS_OF_ONE_CALL));

function cloneOnce(folder: string, localCopy: string, cloneUrl: string): void {
	if (existsSync(folder)) {
		return;
	}
	const unfinished = `${folder}${FOLDER_OF_A_CLONE_THAT_DID_NOT_END}`;
	rmSync(unfinished, { recursive: true, force: true });
	const copy = { folder: localCopy, say: (line: string) => console.error(line) };
	cloneOf({ git, cloneUrl, localCopy: copy }, ["--no-checkout"], unfinished);
	renameSync(unfinished, folder);
}

function main() {
	const [repository, markAuthor, folder, localCopy, cloneUrl, since, ...more] = process.argv.slice(2);
	if (!repository || !markAuthor || !folder || !localCopy || !cloneUrl || !since || more.length > 0) {
		throw new Error(USAGE);
	}
	cloneOnce(folder, localCopy, cloneUrl);
	const { pass } = readLessonPass({ gh, git, repository, markAuthor, folder, since, newestFirst: true });
	process.stdout.write(JSON.stringify(upkeepDraftsOf(loadTemplates(), pass)));
}

try {
	main();
} catch (error) {
	console.error(messageOf(error));
	process.exitCode = 1;
}
