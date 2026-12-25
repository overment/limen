import { join } from "node:path";
import { meshyGrant } from "../extension/meshy-grant.ts";
import { readWebGrant, trustedClient } from "../extension/web-grant.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { ENGINE_BINARY_WHEN_NONE_IS_NAMED } from "../host/engine.ts";
import { type Answer, type Exec, firstLineOf, STATUS_WHEN_THE_PROCESS_DID_NOT_RUN } from "../host/exec.ts";
import type { Check, CheckResult } from "./check.ts";
import { type NodeFacts, shownPath } from "./doctor-facts.ts";
import { type LoginRead, VERSION_IN_AN_ANSWER } from "./read-identity.ts";
import { HOW_TO_WRITE_THE_CONFIGURATION, type Reading } from "./reading.ts";

const LEAST_VERSION = /^>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)/;

const numbersOf = (match: RegExpExecArray) => [1, 2, 3].map((index) => Number(match[index] ?? 0));

function isBelow(have: readonly number[], least: readonly number[]): boolean {
	const differs = have.findIndex((part, index) => part !== least[index]);
	return differs >= 0 && (have[differs] ?? 0) < (least[differs] ?? 0);
}

function nodeResult({ nodeVersion, engines }: NodeFacts): CheckResult {
	const least = LEAST_VERSION.exec(engines.trim());
	const have = VERSION.exec(nodeVersion);
	if (least === null || have === null) {
		return {
			status: "fail",
			detail: `Node ${nodeVersion} and the range "${engines}" of package.json cannot be compared.`,
			fix: 'Write the range in the field "engines.node" of package.json as >=<version>, for example >=24.',
		};
	}
	const major = least[1];
	if (isBelow(numbersOf(have), numbersOf(least))) {
		return {
			status: "fail",
			detail: `Node ${nodeVersion} runs this command; Limen needs ${engines}.`,
			fix: `Install Node ${major} or later (for example: nvm install ${major}), then run ${COMMAND_NAME} doctor again.`,
		};
	}
	return { status: "pass", detail: `Node ${nodeVersion}; Limen needs ${engines}.` };
}

export const nodeCheck = (facts: NodeFacts): Check => ({
	id: "node",
	title: "Node",
	required: true,
	run: () => nodeResult(facts),
});

const INSTALL_GIT: Readonly<Record<string, string>> = {
	darwin: "Install Git: xcode-select --install (or brew install git).",
	linux: "Install Git with the package manager, for example: sudo apt install git.",
};
const INSTALL_GIT_ELSEWHERE = "Install Git: https://git-scm.com/downloads.";

function gitResult(answer: Answer, platform: string): CheckResult {
	const fix = INSTALL_GIT[platform] ?? INSTALL_GIT_ELSEWHERE;
	if (answer.status === STATUS_WHEN_THE_PROCESS_DID_NOT_RUN) {
		return { status: "fail", detail: "git is not on PATH.", fix };
	}
	const version = VERSION_IN_AN_ANSWER.exec(answer.stdout)?.[0];
	if (answer.status !== 0 || version === undefined) {
		return {
			status: "fail",
			detail: `git --version failed: ${firstLineOf(answer.stderr || answer.stdout)}`,
			fix: `Run git --version to see the whole error. ${fix}`,
		};
	}
	return { status: "pass", detail: `git ${version}` };
}

export const gitCheck = (git: Exec, platform: string): Check => ({
	id: "git",
	title: "Git",
	required: true,
	run: () => gitResult(git({ argv: ["--version"] }), platform),
});

const INSTALL_GH = "Install the GitHub CLI (https://cli.github.com), then run: gh auth login";
const WHAT_NEEDS_A_LOGIN_WHEN_THE_APP_WRITES = `${COMMAND_NAME} watch writes as the builder App and needs no login of gh; the checks of a repository read as the builder App; ${COMMAND_NAME} repo add needs a login of gh only for its pull request, so not with --no-prepare`;

type NeedOfALogin = { readonly why: string; readonly wayWithNoLogin: string };
export const A_PERSON_OPENS_THE_PREPARE_PULL_REQUEST: NeedOfALogin = {
	why: "Adding a repository opens its prepare pull request as a person on GitHub.",
	wayWithNoLogin:
		"Or give --no-prepare: the builder App then reads the repository and creates its labels, and no pull request is opened.",
};

function ghResult(read: LoginRead, need: NeedOfALogin | undefined): CheckResult {
	if ("login" in read) {
		const gh = read.version === "" ? "gh" : `gh ${read.version}`;
		return { status: "pass", detail: `${gh}, logged in as ${read.login}` };
	}
	if (!read.installed) {
		return { status: "fail", detail: read.problem, fix: INSTALL_GH };
	}
	if (need === undefined) {
		const detail = `${read.problem} ${WHAT_NEEDS_A_LOGIN_WHEN_THE_APP_WRITES}.`;
		return { status: "warning", detail, fix: "gh auth login, or GH_TOKEN for one command" };
	}
	return { status: "fail", detail: `${read.problem} ${need.why}`, fix: `gh auth login. ${need.wayWithNoLogin}` };
}

export const ghCheck = (login: () => LoginRead, need?: NeedOfALogin): Check => ({
	id: "gh",
	title: "GitHub CLI",
	required: true,
	run: () => ghResult(login(), need),
});

const PI = ENGINE_BINARY_WHEN_NONE_IS_NAMED;
const INSTALL_PI = `npm install -g @earendil-works/pi-coding-agent, then run ${COMMAND_NAME} doctor again.`;

function piResult(answer: Answer): CheckResult {
	if (answer.status === STATUS_WHEN_THE_PROCESS_DID_NOT_RUN) {
		return { status: "fail", detail: `${PI} is not on PATH.`, fix: `Install Pi: ${INSTALL_PI}` };
	}
	if (answer.status !== 0) {
		const why = firstLineOf(answer.stderr || answer.stdout);
		return {
			status: "fail",
			detail: `${PI} --version ended with exit code ${answer.status}: ${why}`,
			fix: `Run ${PI} --version to see the whole error. To install Pi again: ${INSTALL_PI}`,
		};
	}
	const version = VERSION_IN_AN_ANSWER.exec(answer.stdout)?.[0];
	if (version === undefined) {
		return {
			status: "fail",
			detail: `${PI} --version printed no version: ${firstLineOf(answer.stdout)}`,
			fix: `Check that the ${PI} on PATH is Pi. To install it: ${INSTALL_PI}`,
		};
	}
	return { status: "pass", detail: `${PI} ${version}` };
}

export const piCheck = (pi: Exec): Check => ({
	id: "pi",
	title: "Pi",
	required: true,
	run: () => piResult(pi({ argv: ["--version"] })),
});

const repositoriesIn = (count: number) => (count === 1 ? "1 repository" : `${count} repositories`);

function configResult(reading: Reading): CheckResult {
	const read = reading.config();
	const path = shownPath(read.path, reading.facts.home);
	if (read.kind === "read") {
		const { machine, places } = reading.settings().machine;
		const repositories = repositoriesIn(read.config.repositories.length);
		return { status: "pass", detail: `${path}: machine ${machine}, places ${places.join(", ")}; ${repositories}.` };
	}
	if (read.kind === "missing") {
		return {
			status: "fail",
			detail: `${path} does not exist.`,
			fix: `Write it by hand; ${HOW_TO_WRITE_THE_CONFIGURATION}.`,
		};
	}
	return {
		status: "fail",
		detail: read.reason.replace(read.path, path),
		fix: `Correct the field in ${path}; ${HOW_TO_WRITE_THE_CONFIGURATION}.`,
	};
}

export const configCheck = (reading: Reading): Check => ({
	id: "config",
	title: "Configuration",
	required: true,
	run: () => configResult(reading),
});

function webResearchResult(data: string, trusted: typeof trustedClient): CheckResult {
	const grant = readWebGrant(join(data, "web-research"));
	switch (grant) {
		case "missing":
			return { status: "pass", detail: "Disabled (no approval)." };
		case "directory":
			return {
				status: "warning",
				detail: "Invalid or unreadable web-research directory.",
				fix: "Use a directory you own (0700) with no symlinks in its path.",
			};
		case "file":
			return {
				status: "warning",
				detail: "Invalid or unreadable approval file.",
				fix: "Use a regular web-research/approval file you own (0600, no links, at most 512 bytes).",
			};
		case "format":
			return {
				status: "warning",
				detail: "Invalid approval format.",
				fix: "Check the three lines and pinned store paths in web-research/approval against docs/reference.md.",
			};
	}
	for (const client of ["brave-search", "firecrawl-local"] as const) {
		try {
			if (!trusted(grant[client])) {
				return {
					status: "warning",
					detail: `Untrusted Nix client: ${client}.`,
					fix: "Check the approved binary's ownership, permissions and physical store path.",
				};
			}
		} catch {
			return {
				status: "warning",
				detail: `Missing or unreadable Nix client: ${client}.`,
				fix: "Restore the approved store binary or update the pin in web-research/approval.",
			};
		}
	}
	return { status: "pass", detail: "Enabled: web_search, firecrawl_read (sandbox-exec)." };
}

export const meshyCheck = (data: string): Check => ({
	id: "meshy",
	title: "Meshy",
	required: false,
	async run() {
		const approval = await meshyGrant(data);
		if (approval === "missing") {
			return { status: "pass", detail: "Disabled (no approval)." };
		}
		if (approval === "invalid") {
			return {
				status: "warning",
				detail: "Invalid Meshy approval or key.",
				fix: "Check the private meshy directory (0700), approval and key (0600, no links) against docs/reference.md.",
			};
		}
		return { status: "pass", detail: "Enabled: meshy_generate, meshy_status, meshy_download (sandbox-exec)." };
	},
});

export const webResearchCheck = (data: string, trusted = trustedClient): Check => ({
	id: "web-research",
	title: "Web research",
	required: false,
	run: () => webResearchResult(data, trusted),
});
