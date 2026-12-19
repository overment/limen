import assert from "node:assert/strict";
import { test } from "node:test";
import { fastLabelOf } from "../github/label-events.ts";
import { readIssue } from "../github/read.ts";
import type { Exec } from "../host/exec.ts";
import { withTokens } from "../host/github-token.ts";
import { apiPathOf, FAKE_TOKEN, fakeGitHub, OWNER } from "./fake-gh.ts";

type Actor = { readonly login: string; readonly type: "User" | "Bot" } | null;

const EVENTS = "repos/octo/alpha/issues/7/events?per_page=100";
const OCTO: Actor = { login: "octo", type: "User" };
const MAYA: Actor = { login: "maya", type: "User" };
const BUILDER_APP: Actor = { login: "limen-builder[bot]", type: "Bot" };
const PERMISSIONS: Readonly<Record<string, string>> = { octo: "admin", eva: "write", maya: "read" };
const at = (seconds: number) => Date.parse("2026-12-10T04:00:00Z") + seconds * 1000;
const labelEvent = (event: string, name: string, seconds: number, actor: Actor, throughAnApp = false) => ({
	event,
	label: { name },
	created_at: new Date(at(seconds)).toISOString(),
	actor,
	performed_via_github_app: throughAnApp ? { slug: "some-app" } : null,
});

function ghWith(events: readonly unknown[], asked: string[] = []): Exec {
	return ({ argv }) => {
		const path = argv.at(-1) ?? "";
		asked.push(path);
		if (path === EVENTS) {
			return { status: 0, stdout: JSON.stringify([events.slice(0, 1), events.slice(1)]), stderr: "" };
		}
		const [, login = ""] = /^repos\/octo\/alpha\/collaborators\/(.+)\/permission$/.exec(path) ?? [];
		return { status: 0, stdout: JSON.stringify({ permission: PERMISSIONS[login] ?? "none" }), stderr: "" };
	};
}
const read = (events: readonly unknown[]) => fastLabelOf(ghWith(events), "octo/alpha", 7);

test("the label fast counts when the newest event that added it, on any page and in any case of its letters, names a person with write access: the read gives that person and the time of the event", () => {
	const events = [
		labelEvent("labeled", "fast", 10, MAYA),
		labelEvent("labeled", "needs-owner", 20, BUILDER_APP),
		labelEvent("unlabeled", "fast", 30, MAYA),
		labelEvent("labeled", "Fast", 40, OCTO),
		labelEvent("unlabeled", "fast", 50, OCTO),
		labelEvent("labeled", "run:mac", 60, BUILDER_APP),
	];
	assert.deepEqual(read(events), { counts: true, by: "octo", at: at(40) });
	assert.deepEqual(read([labelEvent("labeled", "fast", 10, { login: "eva", type: "User" })]), {
		counts: true,
		by: "eva",
		at: at(10),
	});
});

test("the label fast does not count, with its reason, when an App added it, when a person added it through an App, when the person has no write access, when GitHub names no actor, and when no event added it", () => {
	const notCounted: [readonly unknown[], string][] = [
		[
			[labelEvent("labeled", "fast", 10, BUILDER_APP)],
			"limen-builder[bot] added it as an App or through an App, and only a person may",
		],
		[
			[labelEvent("labeled", "fast", 10, OCTO, true)],
			"octo added it as an App or through an App, and only a person may",
		],
		[[labelEvent("labeled", "fast", 10, MAYA)], "maya added it and has no write access"],
		[[labelEvent("labeled", "fast", 10, null)], "GitHub does not name who added it"],
		[[labelEvent("labeled", "review", 10, OCTO)], "GitHub holds no event that added it"],
		[[], "GitHub holds no event that added it"],
	];
	for (const [events, why] of notCounted) {
		assert.deepEqual(read(events), { counts: false, why });
	}
});

test("the newest event decides, in both directions: a label that an App added after a person does not count, and a label that a person added after an App counts", () => {
	const person = labelEvent("labeled", "fast", 10, OCTO);
	const app = labelEvent("labeled", "fast", 20, BUILDER_APP);
	assert.equal(read([person, app]).counts, false);
	assert.equal(read([app, person]).counts, false, "the time of the event decides, not its place in the list");
	assert.deepEqual(
		read([
			{ ...app, created_at: person.created_at },
			{ ...person, created_at: app.created_at },
		]),
		{
			counts: true,
			by: "octo",
			at: at(20),
		},
	);
});

test("the read asks for the permission only of a person: a label of an App costs the events alone", () => {
	const asked: string[] = [];
	fastLabelOf(ghWith([labelEvent("labeled", "fast", 10, BUILDER_APP)], asked), "octo/alpha", 7);
	assert.deepEqual(asked, [EVENTS]);
	asked.splice(0);
	fastLabelOf(ghWith([labelEvent("labeled", "fast", 10, OCTO)], asked), "octo/alpha", 7);
	assert.deepEqual(asked, [EVENTS, "repos/octo/alpha/collaborators/octo/permission"]);
});

test("a full read of an issue asks for the label fast only when a landing can read it: an issue that a lock holds costs no events and no permission and its read holds no label, and the same issue after the run costs both and names the person", () => {
	const REPOSITORY = "octo/alpha";
	const READ_OF_THE_LABEL = [EVENTS, "repos/octo/alpha/collaborators/octo/permission"];
	const github = fakeGitHub(REPOSITORY, "no-bare-repository");
	const labels = ["run:mac", "fast"];
	github.addIssue({ number: 7, labels, created_at: new Date(at(40)).toISOString(), user: OWNER });
	const fullRead = (aLockHoldsIt: boolean) => {
		github.calls.splice(0);
		const gh = withTokens(github.exec, () => FAKE_TOKEN);
		const { fastLabel } = readIssue(gh, REPOSITORY, 7, "limen-builder[bot]", aLockHoldsIt);
		const requests = github.calls.map((call) => apiPathOf(call.argv));
		return { fastLabel, readOfTheLabel: requests.filter((path) => READ_OF_THE_LABEL.includes(path ?? "")) };
	};
	assert.deepEqual(fullRead(true), { fastLabel: undefined, readOfTheLabel: [] });
	assert.deepEqual(fullRead(false), {
		fastLabel: { counts: true, by: "octo", at: at(40) },
		readOfTheLabel: READ_OF_THE_LABEL,
	});
});
