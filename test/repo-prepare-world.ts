import type { FakeGitHub } from "./apps-fake-github.ts";
import type { FakeRepository } from "./machine-gh.ts";
import { type FakeContents, fakeContents } from "./machine-gh-files.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";

const RUST_PROJECT = { "Cargo.toml": "[package]\n", "src/main.rs": "fn main() {}\n" };
const SANDBOX_ON = { repositories: ["octo/alpha"], sandbox: "sandbox-exec" };

export function prepareWorld(
	github: FakeGitHub,
	options: { files?: Record<string, string>; ruleFile?: string; interactive?: boolean; config?: object } = {},
) {
	const contents: FakeContents = fakeContents(options.files ?? RUST_PROJECT);
	const beta: FakeRepository = repository("octo/beta", {
		contents,
		labels: ["run:studio", "run:mac", "needs-owner", "review", "stop", "fast"],
		...(options.ruleFile === undefined ? {} : { ruleFile: options.ruleFile }),
	});
	const world = machineWorld(github, {
		config: { ...SANDBOX_ON, ...options.config },
		repositories: [beta],
		...(options.interactive === undefined ? {} : { interactive: options.interactive }),
	});
	installBoth(github, "octo", ["alpha", "beta"]);
	return { ...world, beta, contents };
}

export function mergeTheOpenPullRequest(beta: FakeRepository) {
	const pull = beta.contents.pullRequests.find(({ state }) => state === "open");
	if (pull === undefined) {
		throw new Error("no open pull request");
	}
	for (const [path, text] of Object.entries(pull.files)) {
		if (path === ".github/limen.json") {
			beta.ruleFile = text;
			continue;
		}
		beta.contents.files[path] = text;
	}
	pull.state = "closed";
}

export const writesToGitHub = (world: ReturnType<typeof machineWorld>) =>
	world.gh.calls.filter((call) => call.argv[0] === "label" || call.argv.includes("--method"));
