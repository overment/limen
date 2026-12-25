import assert from "node:assert/strict";
import { execOf } from "../host/exec.ts";
import { settleLessons } from "../host/guide-change.ts";
import { lessonPass, readerOfGuides } from "../host/lesson-pass.ts";
import { selectLessons } from "../host/lesson-selection.ts";
import { lessonGitHub, REPOSITORY, WRITER } from "./lesson-github.ts";
import { commitFiles, type FilesOfATest, gitIn, repositoryWith } from "./project-repository.ts";

export const GUIDES: FilesOfATest = {
	".github/limen.json": '{ "context": ["docs/promise.md"] }\n',
	"AGENTS.md": "# Ferry\n\nA passenger never loses a booked seat.\n",
	"docs/promise.md": "# Promise\n\nEvery boarding opens a dialog that the passenger must confirm.\n",
	"guides/tides.md":
		"# Tides\n\n- For a tide change run `test/harbor-north.ts`.\n- The tables round down, so a late ferry waits.\n",
	"guides/ramps.md": "# Ramps\n\n- Decision 14 explains the ramp angle: see [the old note](../notes/ramp.txt).\n",
	"src/boarding.ts": "export const boarding = 'dialog';\n",
	"src/tides.ts": "export const tides = 1;\n",
	install: "A file whose name is a plain word.\n",
};

const git = execOf("git");

export function lessonWorld(files: FilesOfATest = GUIDES) {
	const { folder, commit: start } = repositoryWith(files);
	const github = lessonGitHub();
	const mergeTask = (issue: number, branch: FilesOfATest, squash: FilesOfATest = {}) => {
		const base = gitIn(folder, "rev-parse", "HEAD");
		gitIn(folder, "switch", "-qc", `run/${issue}`);
		const head = commitFiles(folder, branch, `Work on ${issue}`);
		gitIn(folder, "switch", "-q", "main");
		gitIn(folder, "merge", "--squash", `run/${issue}`);
		const merged = commitFiles(folder, squash, `Land ${issue}`);
		github.pull(issue, { state: "closed", merged });
		return { issue, base, head, merged };
	};
	const place = () => ({ git, folder, current: gitIn(folder, "rev-parse", "main") });
	const pass = () => lessonPass(selectLessons({ gh: github.gh, repository: REPOSITORY, markAuthor: WRITER }), place());
	const look = () => {
		const result = pass();
		assert.ok(result.kind === "look", JSON.stringify(result));
		return result.packet;
	};
	return {
		...github,
		folder,
		start,
		mergeTask,
		change: (changed: FilesOfATest, message: string) => commitFiles(folder, changed, message),
		textAt: (path: string) => readerOfGuides(place())(path),
		pass,
		look,
		settle: (judgment: object) => {
			const packet = look();
			return settleLessons(packet, { key: packet.key, ...judgment }, readerOfGuides(place()));
		},
		packetFor: (run: string) =>
			look().reports.find((report) => report.run === run) ?? assert.fail(`${run} is not in the packet`),
	};
}
