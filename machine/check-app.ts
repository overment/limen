import { askGitHub, isRecord, refusal } from "../apps/api.ts";
import { type AppRole, GITHUB, installLinkOf } from "../apps/manifest.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { howToGetTheApps } from "../host/writer.ts";
import { type Check, type CheckResult, type NextCommand, problemOf } from "./check.ts";
import { shownPath } from "./doctor-facts.ts";
import type { Reading } from "./reading.ts";

const TITLE_OF_AN_APP: Readonly<Record<AppRole, string>> = {
	builder: "Builder App",
	reviewer: "Reviewer App",
};
const WHAT_NEEDS_THE_REVIEWER = "Reviews by code need it.";
const LOGIN_WHEN_GH_HAS_NONE = "<login>";

const loginOrPlaceholder = (reading: Reading) => {
	const read = reading.login();
	return "login" in read ? read.login : LOGIN_WHEN_GH_HAS_NONE;
};

export function appsStepOf(reading: Reading): NextCommand {
	const command = `${COMMAND_NAME} apps create --owner ${loginOrPlaceholder(reading)}`;
	return { command, why: "Create the two GitHub Apps of Limen, once for each account." };
}

function howToGetTheAppsHere(reading: Reading): string {
	const { appsFile, keys } = limenPlacesOf(reading.facts);
	const shown = (path: string) => shownPath(path, reading.facts.home);
	return howToGetTheApps(shown(appsFile), shown(keys), loginOrPlaceholder(reading));
}

function appResult(reading: Reading, role: AppRole, required: boolean): CheckResult {
	const access = reading.app(role);
	if ("jwt" in access) {
		return { status: "pass", detail: `${access.app.name} (App ${access.app.id}); its key is in ${access.where}.` };
	}
	const why = required ? "" : ` ${WHAT_NEEDS_THE_REVIEWER}`;
	return { status: problemOf(required), detail: `${access.problem}${why}`, fix: howToGetTheAppsHere(reading) };
}

export function appCheck(reading: Reading, role: AppRole): Check {
	const required = role === "builder";
	return { id: role, title: TITLE_OF_AN_APP[role], required, run: () => appResult(reading, role, required) };
}

type InstallationOf =
	| { readonly kind: "on-the-repository" }
	| { readonly kind: "on-the-owner-only"; readonly settings: string }
	| { readonly kind: "not-on-the-owner" };

const NOT_INSTALLED = 404;
const FOUND = 200;
const ACCOUNT_TYPE_OF_AN_ORGANIZATION = "Organization";

function settingsOfAnInstallation(id: number, accountType: string, login: string): string {
	return accountType === ACCOUNT_TYPE_OF_AN_ORGANIZATION
		? `${GITHUB}/organizations/${encodeURIComponent(login)}/settings/installations/${id}`
		: `${GITHUB}/settings/installations/${id}`;
}

function installationOnTheOwner(body: unknown, owner: string): InstallationOf | undefined {
	const account = isRecord(body) && isRecord(body.account) ? body.account : undefined;
	if (!isRecord(body) || typeof body.id !== "number" || account === undefined) {
		return undefined;
	}
	const login = typeof account.login === "string" ? account.login : owner;
	const type = typeof account.type === "string" ? account.type : "";
	return { kind: "on-the-owner-only", settings: settingsOfAnInstallation(body.id, type, login) };
}

async function installationOf(api: string, jwt: string, repository: string): Promise<InstallationOf> {
	const [owner = "", name = ""] = repository.split("/");
	const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`;
	const ofTheRepository = `the installation of the App on ${repository}`;
	const onTheRepository = await askGitHub(`${api}${path}`, { what: ofTheRepository, bearer: jwt });
	if (onTheRepository.status === FOUND) {
		return { kind: "on-the-repository" };
	}
	if (onTheRepository.status !== NOT_INSTALLED) {
		throw refusal(ofTheRepository, onTheRepository);
	}
	const ofTheOwner = `the installation of the App on ${owner}`;
	const pathOfTheOwner = `/users/${encodeURIComponent(owner)}/installation`;
	const onTheOwner = await askGitHub(`${api}${pathOfTheOwner}`, { what: ofTheOwner, bearer: jwt });
	if (onTheOwner.status === NOT_INSTALLED) {
		return { kind: "not-on-the-owner" };
	}
	const found = onTheOwner.status === FOUND ? installationOnTheOwner(onTheOwner.body, owner) : undefined;
	if (found === undefined) {
		throw refusal(ofTheOwner, onTheOwner);
	}
	return found;
}

async function installedResult(reading: Reading, repository: string, role: AppRole): Promise<CheckResult> {
	const required = role === "builder";
	const access = reading.app(role);
	if (!("jwt" in access)) {
		return { status: "skipped", detail: `No ${role} App is stored on this machine.` };
	}
	const { name, slug } = access.app;
	const where = await installationOf(reading.facts.api, access.jwt, repository);
	if (where.kind === "on-the-repository") {
		return { status: "pass", detail: `${name} is installed here.` };
	}
	const why = required ? "" : ` ${WHAT_NEEDS_THE_REVIEWER}`;
	const [owner] = repository.split("/");
	if (where.kind === "on-the-owner-only") {
		return {
			status: problemOf(required),
			detail: `${name} is installed on ${owner}, but not on this repository.${why}`,
			fix: `Add ${repository} to the installation: ${where.settings}`,
		};
	}
	return {
		status: problemOf(required),
		detail: `${name} is not installed on ${owner}.${why}`,
		fix: `Install it on ${repository}: ${installLinkOf(GITHUB, slug)}`,
	};
}

export const installedCheck = (reading: Reading, repository: string, role: AppRole): Check => ({
	id: `${role}-installed`,
	title: TITLE_OF_AN_APP[role],
	required: role === "builder",
	needs: [role, "reach"],
	run: () => installedResult(reading, repository, role),
});
