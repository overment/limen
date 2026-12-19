import { isRecord } from "../apps/api.ts";
import { readStoredApps, type StoredApp } from "../apps/config.ts";
import { botLoginOf, tokenForRun } from "../apps/token.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import { commitOfTheCopy } from "../host/build.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Answer, type Call, firstLineOf, isATimeOut } from "../host/exec.ts";
import { gitCredentialOfTheToken } from "../host/github-token.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { runsToDrain } from "../host/machine.ts";
import { type Check, type CheckResult, type Finding, runChecks } from "./check.ts";
import { shownPath } from "./doctor-facts.ts";
import { legacyDotRuns } from "./update-legacy.ts";
import { newVersionResult, type StagingFacts } from "./update-new-version.ts";
import { fetchPublicMain, publicOrigin } from "./update-public.ts";

export type UpdateFacts = StagingFacts & {
	readonly version: string;
	readonly pin?: { readonly repository: string; readonly commit: string; readonly public?: true };
};
type VersionOfACopy = { readonly version: string | undefined; readonly short: string };
export type NewestVersion = VersionOfACopy & { readonly commit: string };
type LiveRun = {
	readonly run: string;
	readonly repository: string;
	readonly issue: number;
	readonly startedAt: number;
	readonly processAlive: boolean;
};
type UpdateOutcome = "up-to-date" | "ready" | "refused";
export type UpdateReport = {
	readonly outcome: UpdateOutcome;
	readonly copy: string;
	readonly current: VersionOfACopy | undefined;
	readonly newest: NewestVersion | undefined;
	readonly behind: number | undefined;
	readonly findings: readonly Finding[];
	readonly liveRuns: readonly LiveRun[];
};

type GitOfTheCopy = (argv: readonly string[], more?: Pick<Call, "environment" | "timeoutMs">) => Answer;
type Seen = { current?: VersionOfACopy; newest?: NewestVersion; behind?: number };

const REMOTE = "origin";
const BRANCH_OF_AN_INSTALLED_COPY = "main";
const NEWEST = `${REMOTE}/${BRANCH_OF_AN_INSTALLED_COPY}`;
const REF_OF_THE_NEWEST = `refs/remotes/${NEWEST}`;
const REFSPEC_OF_THE_FETCH = `+refs/heads/${BRANCH_OF_AN_INSTALLED_COPY}:${REF_OF_THE_NEWEST}`;
const MOST_MS_OF_THE_FETCH = 120_000;
const GIT_ASKS_NO_QUESTION = { GIT_TERMINAL_PROMPT: "0" };
const REPOSITORY_OF_GITHUB_OVER_HTTPS = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const MOST_CHANGED_FILES_NAMED = 5;
const LETTERS_BEFORE_THE_PATH_IN_A_STATUS_LINE = 3;

const commitsIn = (count: number) => (count === 1 ? "1 commit" : `${count} commits`);
const whyGitFailed = (answer: Answer, secrets: readonly string[] = []) =>
	withoutSecrets(firstLineOf(answer.stderr || answer.stdout), secrets);

function copyResult(facts: UpdateFacts, seen: Seen): CheckResult {
	const shown = shownPath(facts.copy, facts.home);
	const short = commitOfTheCopy(facts.program("git"), facts.copy);
	if (short === undefined) {
		return {
			status: "fail",
			detail: `${shown} is not the top folder of a Git checkout, so Git cannot update it.`,
			fix: 'Install Limen as a Git clone: README.md, section "Install".',
		};
	}
	seen.current = { version: facts.version, short };
	return { status: "pass", detail: `${shown} is a Git checkout at commit ${short}.` };
}

type Problem = { readonly problem: string; readonly fix: string };
type IdentityOfTheFetch = { readonly inWords: string; readonly token?: string } | Problem;

function storedBuilder(facts: UpdateFacts): { readonly builder: StoredApp | undefined } | Problem {
	const { appsFile } = limenPlacesOf(facts);
	try {
		return { builder: readStoredApps(appsFile).builder };
	} catch (error) {
		const fix = `Correct ${shownPath(appsFile, facts.home)}, or copy it from a machine that has the Apps.`;
		return { problem: messageOf(error), fix };
	}
}

async function tokenOfTheBuilder(facts: UpdateFacts, builder: StoredApp, owner: string, name: string) {
	const { appsFile } = limenPlacesOf(facts);
	const request = { role: "builder", owner, repositories: [name], appsFile, api: facts.api } as const;
	try {
		const { token } = await tokenForRun({ ...request, store: facts.store() });
		return { inWords: `as ${botLoginOf(builder.slug)}, the builder App`, token };
	} catch (error) {
		return {
			problem: `The builder App ${builder.name} gives no token for ${owner}/${name}: ${messageOf(error)}`,
			fix: `For a public source use ${COMMAND_NAME} update --public --pin ${owner}/${name}@SHA. For a private source check the builder App installation.`,
		};
	}
}

async function identityOfTheFetch(facts: UpdateFacts, url: string): Promise<IdentityOfTheFetch> {
	const stored = storedBuilder(facts);
	if ("problem" in stored) {
		return stored;
	}
	if (stored.builder === undefined) {
		return { inWords: "with plain Git, because no builder App is stored" };
	}
	const [, owner, name] = REPOSITORY_OF_GITHUB_OVER_HTTPS.exec(url) ?? [];
	if (owner === undefined || name === undefined) {
		const why = `the URL of ${REMOTE} is not a repository of github.com over HTTPS, which is what a token of an App opens`;
		return { inWords: `with plain Git, because ${why}` };
	}
	return await tokenOfTheBuilder(facts, stored.builder, owner, name);
}

export function versionAt(git: GitOfTheCopy, ref: string): NewestVersion | undefined {
	const answer = git(["log", "-1", "--format=%H%n%h", ref]);
	const [, commit, short] = /^([a-f0-9]{40})\n([a-f0-9]+)\n$/.exec(answer.stdout) ?? [];
	if (answer.status !== 0 || answer.stderr || !commit || !short || !commit.startsWith(short)) {
		return undefined;
	}
	const manifest = git(["show", `${commit}:package.json`]);
	return { commit, short, version: manifest.status === 0 ? versionIn(manifest.stdout) : undefined };
}

function versionIn(manifestText: string): string | undefined {
	try {
		const manifest: unknown = JSON.parse(manifestText);
		return isRecord(manifest) && typeof manifest.version === "string" ? manifest.version : undefined;
	} catch {
		return undefined;
	}
}

function fetchAs(git: GitOfTheCopy, token: string | undefined): NewestVersion | string {
	const credential = token === undefined ? {} : { ...gitCredentialOfTheToken(), GH_TOKEN: token };
	const fetched = git(["fetch", REMOTE, REFSPEC_OF_THE_FETCH], {
		environment: { ...GIT_ASKS_NO_QUESTION, ...credential },
		timeoutMs: MOST_MS_OF_THE_FETCH,
	});
	if (fetched.status !== 0) {
		return `failed (exit ${fetched.status}): ${whyGitFailed(fetched, token === undefined ? [] : [token])}`;
	}
	return versionAt(git, REF_OF_THE_NEWEST) ?? `ended, but Git names no commit for ${REF_OF_THE_NEWEST}`;
}

const GITHUB_ORIGIN =
	/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/;

const CHECK_PIN = "Verify the installed source and the reviewed main commit before retrying. Do not drop --pin.";
const WRONG_SOURCE = "The pinned update needs the main branch and the named GitHub origin.";

export function pinnedSource(git: GitOfTheCopy, url: string, repository: string) {
	if (GITHUB_ORIGIN.exec(url)?.[1] !== repository) {
		return false;
	}
	const branch = git(["symbolic-ref", "-q", "HEAD"]);
	return branch.status === 0 && !branch.stderr && branch.stdout === `refs/heads/${BRANCH_OF_AN_INSTALLED_COPY}\n`;
}

function originOf(git: GitOfTheCopy, pin: UpdateFacts["pin"]) {
	return git(["remote", "get-url", ...(pin?.public ? ["--all"] : []), REMOTE]);
}

function matchesPin(git: GitOfTheCopy, origin: Answer, pin: NonNullable<UpdateFacts["pin"]>) {
	return (
		origin.status === 0 &&
		!origin.stderr &&
		pinnedSource(git, origin.stdout.trim(), pin.repository) &&
		(!pin.public || publicOrigin(git, origin.stdout, pin.repository))
	);
}

export function pinProblem(facts: UpdateFacts, target: string): string | undefined {
	if (facts.pin === undefined) {
		return undefined;
	}
	const git = gitOfTheCopy(facts);
	try {
		if (!matchesPin(git, originOf(git, facts.pin), facts.pin)) {
			return WRONG_SOURCE;
		}
		const tracked = git(["rev-parse", "--verify", REF_OF_THE_NEWEST]);
		if (
			target !== facts.pin.commit ||
			tracked.status !== 0 ||
			tracked.stderr ||
			tracked.stdout !== `${facts.pin.commit}\n`
		) {
			return "The checked commit and origin/main must both match --pin.";
		}
		const reachable = git(["merge-base", "--is-ancestor", "HEAD", target]);
		return reachable.status === 0 && !reachable.stderr && !reachable.stdout
			? undefined
			: "The copy cannot fast-forward to the pinned commit.";
	} catch (error) {
		if (isATimeOut(error)) {
			return `Git could not verify --pin: ${messageOf(error)}`;
		}
		throw error;
	}
}

async function fetchResult(facts: UpdateFacts, git: GitOfTheCopy, seen: Seen): Promise<CheckResult> {
	const copy = shownPath(facts.copy, facts.home);
	const origin = originOf(git, facts.pin);
	if (facts.pin && !matchesPin(git, origin, facts.pin)) {
		const detail = facts.pin.public
			? "Public updates require main and one matching GitHub HTTPS origin."
			: WRONG_SOURCE;
		return { status: "fail", detail, fix: CHECK_PIN };
	}
	if (facts.pin?.public) {
		const failure = fetchPublicMain(facts, facts.pin, REF_OF_THE_NEWEST, MOST_MS_OF_THE_FETCH);
		if (failure) {
			return { status: "fail", detail: failure, fix: CHECK_PIN };
		}
		const newest = versionAt(git, REF_OF_THE_NEWEST);
		if (newest?.commit !== facts.pin.commit) {
			return { status: "fail", detail: "Cannot verify the imported public commit.", fix: CHECK_PIN };
		}
		seen.newest = newest;
		return { status: "pass", detail: `Fetched ${NEWEST} anonymously: commit ${newest.short}.` };
	}
	if (origin.status !== 0) {
		return {
			status: "fail",
			detail: `The copy has no remote ${REMOTE}: ${whyGitFailed(origin)}`,
			fix: `Name the repository of Limen: git -C ${copy} remote add ${REMOTE} <url>.`,
		};
	}
	const identity = await identityOfTheFetch(facts, origin.stdout.trim());
	if ("problem" in identity) {
		return { status: "fail", detail: identity.problem, fix: identity.fix };
	}
	const newest = fetchAs(git, identity.token);
	if (typeof newest === "string") {
		return {
			status: "fail",
			detail: `The fetch of ${NEWEST} ${identity.inWords} ${newest}`,
			fix: `Run git -C ${copy} fetch ${REMOTE} to see the whole error, and check the network and the access to the repository.`,
		};
	}
	if (facts.pin !== undefined && newest.commit !== facts.pin.commit) {
		return {
			status: "fail",
			detail: "The fetched origin/main does not match --pin. Nothing was staged.",
			fix: CHECK_PIN,
		};
	}
	seen.newest = newest;
	return { status: "pass", detail: `Fetched ${NEWEST} ${identity.inWords}: commit ${newest.short}.` };
}

function cleanResult(facts: UpdateFacts, git: GitOfTheCopy, includeIgnored = false): CheckResult {
	const copy = shownPath(facts.copy, facts.home);
	const extra = includeIgnored ? ["--untracked-files=normal", "--ignored"] : [];
	const answer = git(["--no-optional-locks", "status", "--porcelain", ...extra]);
	const fix = `Look at them with git -C ${copy} status. Keep them in another place or remove them: an update never overwrites a change.`;
	if (answer.status !== 0) {
		return { status: "fail", detail: `git status failed (exit ${answer.status}): ${whyGitFailed(answer)}`, fix };
	}
	const changed = answer.stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => line.slice(LETTERS_BEFORE_THE_PATH_IN_A_STATUS_LINE));
	if (changed.length === 0) {
		return { status: "pass", detail: "Each file of the copy is the file of its commit." };
	}
	const named = changed.slice(0, MOST_CHANGED_FILES_NAMED).join(", ");
	const more =
		changed.length > MOST_CHANGED_FILES_NAMED ? `, and ${changed.length - MOST_CHANGED_FILES_NAMED} more` : "";
	const count = changed.length === 1 ? "1 file is changed or new" : `${changed.length} files are changed or new`;
	return { status: "fail", detail: `The copy is not clean: ${count}: ${named}${more}.`, fix };
}

function fastForwardResult(facts: UpdateFacts, git: GitOfTheCopy, seen: Seen): CheckResult {
	const copy = shownPath(facts.copy, facts.home);
	const answer = git(["rev-list", "--left-right", "--count", `HEAD...${facts.pin?.commit ?? REF_OF_THE_NEWEST}`]);
	const [, left, right] = /^(\d+)\t(\d+)\n$/.exec(answer.stdout) ?? [];
	const ahead = Number(left);
	const behind = Number(right);
	if (answer.status !== 0 || answer.stderr || !Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) {
		return {
			status: "fail",
			detail: `Git could not verify the distance to ${NEWEST} (exit ${answer.status}).`,
			fix: `Run git -C ${copy} status to see the state of the copy.`,
		};
	}
	seen.behind = behind;
	if (ahead > 0) {
		return {
			status: "fail",
			detail: `The copy cannot fast-forward: it holds ${commitsIn(ahead)} that ${NEWEST} does not hold, and ${NEWEST} holds ${commitsIn(behind)} that the copy does not hold.`,
			fix: `See them with git -C ${copy} log ${NEWEST}..HEAD. Keep them on another branch, then set the copy to a commit of ${NEWEST}.`,
		};
	}
	if (behind === 0) {
		return { status: "pass", detail: `The copy is at the commit of ${NEWEST}.` };
	}
	return {
		status: "pass",
		detail: `The copy is ${commitsIn(behind)} behind ${NEWEST}, and a fast-forward reaches it.`,
	};
}

function newVersionOrSkipped(facts: UpdateFacts, seen: Seen): CheckResult {
	if (seen.newest === undefined || seen.behind === undefined || seen.behind === 0) {
		return { status: "skipped", detail: "The copy is up to date, so there is no new version to check." };
	}
	return newVersionResult(facts, seen.newest);
}

export const gitOfTheCopy =
	(facts: UpdateFacts): GitOfTheCopy =>
	(argv, more = {}) =>
		facts.program("git")({ argv, cwd: facts.copy, ...more });

export function whyTheCopyCannotMove(
	facts: UpdateFacts,
	old: string | undefined,
	includeIgnored = false,
): string | undefined {
	if (old === undefined) {
		return "Git names no commit for HEAD of the copy.";
	}
	const clean = cleanResult(facts, gitOfTheCopy(facts), includeIgnored);
	return clean.status === "pass" ? undefined : clean.detail;
}

function updateChecks(facts: UpdateFacts, seen: Seen): readonly Check[] {
	const git = gitOfTheCopy(facts);
	return [
		{ id: "copy", title: "Copy", required: true, run: () => copyResult(facts, seen) },
		{ id: "fetch", title: "Fetch", required: true, needs: "copy", run: () => fetchResult(facts, git, seen) },
		{ id: "clean", title: "Clean", required: true, needs: "copy", run: () => cleanResult(facts, git) },
		{
			id: "fast-forward",
			title: "Fast-forward",
			required: true,
			needs: "fetch",
			run: () => fastForwardResult(facts, git, seen),
		},
		{
			id: "new-version",
			title: "New version",
			required: true,
			needs: ["clean", "fast-forward"],
			run: () => newVersionOrSkipped(facts, seen),
		},
	];
}

function liveRunsOf(facts: UpdateFacts): LiveRun[] {
	const { runs } = limenPlacesOf(facts);
	return [...runsToDrain(runs), ...legacyDotRuns(runs).pending].map(({ facts: run, processAlive }) => ({
		run: run.run,
		repository: run.repository,
		issue: run.issue,
		startedAt: run.started,
		processAlive,
	}));
}

function outcomeOf(findings: readonly Finding[], behind: number | undefined): UpdateOutcome {
	if (behind === undefined || findings.some(({ status }) => status === "fail")) {
		return "refused";
	}
	return behind === 0 ? "up-to-date" : "ready";
}

export async function updateReport(facts: UpdateFacts): Promise<UpdateReport> {
	const seen: Seen = {};
	const findings = await runChecks(updateChecks(facts, seen));
	const problem = seen.newest && pinProblem(facts, seen.newest.commit);
	if (problem) {
		findings.push({ id: "pin", title: "Pin", status: "fail", required: true, detail: problem, fix: CHECK_PIN });
	}
	return {
		outcome: outcomeOf(findings, seen.behind),
		copy: facts.copy,
		current: seen.current,
		newest: seen.newest,
		behind: seen.behind,
		findings,
		liveRuns: liveRunsOf(facts),
	};
}
