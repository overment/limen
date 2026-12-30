import { readObject, textIn } from "../github/api-json.ts";
import { readBranchTip } from "../github/pull-requests.ts";
import { type Exec, succeeded } from "./exec.ts";
import { type LessonPass, lessonPass } from "./lesson-pass.ts";
import { selectLessons } from "./lesson-selection.ts";

type Reading = {
	readonly gh: Exec;
	readonly git: Exec;
	readonly repository: string;
	readonly markAuthor: string;
	readonly folder: string;
	readonly since?: string;
	readonly newestFirst?: boolean;
};
type PlaceOfAPass = { readonly git: Exec; readonly folder: string; readonly current: string };

export function readLessonPass(reading: Reading): { readonly pass: LessonPass; readonly place: PlaceOfAPass } {
	const { gh, git, repository, folder } = reading;
	const selection = selectLessons(reading);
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
	return { pass: lessonPass(selection, place), place };
}
