import { readIssue } from "../github/read.ts";
import { type FakeGitHub, type FakeUser, fakeGitHub, secondsOnly } from "./fake-gh.ts";

export const QUESTION_REPOSITORY = "octo/demo";
export const WRITER: FakeUser = { login: "limen-builder-octo[bot]", type: "Bot" };
export const PERSON: FakeUser = { login: "octo", type: "User" };
const BASE_TIME = Date.parse("2026-11-22T01:00:00Z");
export const at = (minutes: number) => secondsOnly(BASE_TIME + minutes * 60_000);

export const gitHubOfTheQuestion = (): FakeGitHub =>
	fakeGitHub(QUESTION_REPOSITORY, "/a-bare-repository-that-no-read-needs");

export const readAsTheWriter = (github: FakeGitHub, number: number) =>
	readIssue(github.exec, QUESTION_REPOSITORY, number, WRITER.login);
