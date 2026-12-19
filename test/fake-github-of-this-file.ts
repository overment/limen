import { after } from "node:test";
import { type FakeGitHub, startFakeGitHub } from "./apps-fake-github.ts";

export async function fakeGitHubOfThisFile(): Promise<FakeGitHub> {
	const github = await startFakeGitHub();
	after(() => github.close());
	return github;
}
