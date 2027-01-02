import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { instructionsText } from "../machine/repository-templates.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { fakeContents } from "./machine-gh-files.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";

const github = await fakeGitHubOfThisFile();

const TWO = { repositories: ["octo/alpha", "octo/beta"] };
const ALL_LABELS = ["run:studio", "run:mac", "needs-owner", "review"];

function twoRepositories() {
	const world = machineWorld(github, {
		config: TWO,
		repositories: [
			repository("octo/alpha", {
				labels: ALL_LABELS,
				contents: fakeContents({ ".github/limen.md": instructionsText() }),
			}),
			repository("octo/beta", {
				isPrivate: false,
				labels: ["run:studio"],
				ruleFile: '{"merge":"ready"}',
				secrets: ["NPM_TOKEN"],
			}),
		],
	});
	installBoth(github, "octo", ["alpha", "beta"]);
	return world;
}

const TRANSCRIPT_OF_TWO_REPOSITORIES = [
	"Limen doctor",
	"Checks this machine and the repositories of its configuration.",
	"",
	"This machine",
	"  ✓ pass     Node           Node 24.1.0; Limen needs >=24.",
	"  ✓ pass     Git            git 2.50.1",
	"  ✓ pass     GitHub CLI     gh 2.83.0, logged in as octo",
	"  ✓ pass     Pi             pi 1.5.0",
	"  ✓ pass     Configuration  ~/.config/limen/config.json: machine studio, places",
	"                            studio, mac; 2 repositories.",
	"  ✓ pass     Sandbox        sandbox-exec runs. The configuration adds no Mach",
	"                            service to those of every run. It adds no Unix",
	"                            socket. It adds no variable to the environment of a",
	"                            command.",
	"  ✓ pass     Node inside    node v24.1.0 runs inside the sandbox, as in a run.",
	"  ! warning  Runs folder    ~/.local/share/limen/runs is inside your home",
	"                            folder, so a program in a run that opens each folder",
	"                            above its run fails: the sandbox lets no command",
	"                            list your home folder.",
	"                            fix: Name a folder outside your home folder in the",
	'                                 field "runsFolder" of the configuration file;',
	'                                 README.md, section "Install", shows each field.',
	"  ✓ pass     Web research   Disabled (no approval).",
	"  ✓ pass     Meshy          Disabled (no approval).",
	"  ✓ pass     Builder App    limen-builder-octo (App 5101); its key is in the key",
	"                            folder ~/.config/limen/keys.",
	"  ✓ pass     Reviewer App   limen-reviewer-octo (App 5202); its key is in the",
	"                            key folder ~/.config/limen/keys.",
	"  - skipped  Engine         Not run: it asks the model one short question. Run:",
	"                            limen doctor --engine",
	"",
	"octo/alpha",
	"  ✓ pass     Reach          Private; the default branch is main. Read as octo,",
	"                            the login of gh.",
	"  ✓ pass     Issues         Issues are on.",
	"  ✓ pass     Builder App    limen-builder-octo is installed here.",
	"  ✓ pass     Reviewer App   limen-reviewer-octo is installed here.",
	"  ✓ pass     Labels         The labels of the places of this machine exist:",
	"                            run:studio, run:mac.",
	"  ✓ pass     Rule file      No rule file, so the default holds. Review: when a",
	"                            pull request or its issue has the label review,",
	"                            which a run can ask for. Merge: by code, after an",
	"                            approval. Method: squash. To merge yourself, put",
	'                            {"merge":"owner"} in .github/limen.json on the',
	"                            default branch.",
	"  ✓ pass     Project text   No AGENTS.md and no listed file: a run gets no",
	"                            project text.",
	"  ✓ pass     Merge method   The repository allows squash, the method of the",
	"                            rule.",
	"  ✓ pass     Secrets        The repository has no Actions secret.",
	"  ✓ pass     Instructions   .github/limen.md is version 27.",
	"  ✓ pass     Base checks    main has check results, the newest at commit",
	"                            cccccccccccccccccccccccccccccccccccccccc. Each run",
	"                            is told what they say.",
	"",
	"octo/beta",
	"  ✓ pass     Reach          Public; the default branch is main. Read as octo,",
	"                            the login of gh.",
	"  ✓ pass     Issues         Issues are on.",
	"  ✓ pass     Builder App    limen-builder-octo is installed here.",
	"  ✓ pass     Reviewer App   limen-reviewer-octo is installed here.",
	"  ! warning  Labels         run:mac is missing, so an issue cannot ask this",
	"                            machine for a run with it.",
	"                            fix: limen repo add octo/beta creates it.",
	"  ✓ pass     Rule file      Review: when a pull request or its issue has the",
	"                            label review, which a run can ask for. Merge: by",
	"                            code, after an approval or when no review is needed.",
	"                            Method: squash. Context: 0 listed files.",
	"  ✓ pass     Project text   No AGENTS.md and no listed file: a run gets no",
	"                            project text.",
	"  ✓ pass     Merge method   The repository allows squash, the method of the",
	"                            rule.",
	"  ! warning  Secrets        1 Actions secret: NPM_TOKEN. The code of a run can",
	"                            read a repository secret through CI.",
	"                            fix: Move each one to an environment that only the",
	"                                 default branch can use:",
	"                                 https://github.com/octo/beta/settings/environments",
	"  ! warning  Instructions   No .github/limen.md: an agent that is not a run does",
	"                            not learn how to hand work to Limen.",
	"                            fix: limen repo add octo/beta offers it in a pull",
	"                                 request.",
	"  ✓ pass     Base checks    main has check results, the newest at commit",
	"                            cccccccccccccccccccccccccccccccccccccccc. Each run",
	"                            is told what they say.",
	"",
	"30 of 35 checks passed; 4 warnings, 1 skipped.",
	"",
	"Next:",
	"  limen watch  Start the loop of this machine.",
	"",
].join("\n");

test("limen doctor shows the machine and each repository of the configuration as groups, a summary and the next step", async () => {
	const world = twoRepositories();
	assert.equal(await dispatch(["doctor"], world.parts), 0);
	assert.equal(world.script.shown(), TRANSCRIPT_OF_TWO_REPOSITORIES);
});

test("only the Mac doctor checks hidden web and Meshy approvals without printing their contents", async () => {
	for (const platform of ["darwin", "linux"]) {
		const { parts, home, script } = machineWorld(github, {
			config: { repositories: ["octo/alpha"], sandbox: "none" },
			repositories: [repository("octo/alpha")],
		});
		installBoth(github, "octo", ["alpha"]);
		const dataHome = join(realpathSync(home), "other-data");
		const folder = join(dataHome, "limen", "web-research");
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		writeFileSync(join(folder, "approval"), "/private/secret-key\n", { mode: 0o600 });
		const meshyFolder = join(dataHome, "limen", "meshy");
		mkdirSync(meshyFolder, { mode: 0o700 });
		writeFileSync(join(meshyFolder, "approval"), "all-sandboxed-repositories\n", { mode: 0o600 });
		writeFileSync(join(meshyFolder, "key"), "private-meshy-secret-key", { mode: 0o600 });
		const environment = { ...parts.watch.environment, XDG_DATA_HOME: dataHome };
		const watch = { ...parts.watch, environment, platform };
		assert.equal(await dispatch(["doctor", "--json"], { ...parts, watch }), 0, script.shown());
		assert.doesNotMatch(script.shown(), /secret-key/);
		const checks = JSON.parse(script.shown()).checks;
		const meshy = checks.filter(({ id }: { id: string }) => id === "meshy");
		assert.equal(meshy.length, platform === "linux" ? 0 : 1);
		if (platform === "darwin") {
			assert.match(meshy[0].detail, /Enabled: meshy_generate/);
		}
		const findings = checks.filter(({ id }: { id: string }) => id === "web-research");
		if (platform === "linux") {
			assert.deepEqual(findings, []);
		} else {
			assert.equal(findings.length, 1);
			assert.equal(findings[0].status, "warning");
			assert.match(findings[0].detail, /Invalid approval format/);
		}
	}
});

test("limen doctor makes 21 requests to GitHub for two repositories, each a read, and none of them writes", async () => {
	const world = twoRepositories();
	assert.equal(await dispatch(["doctor", "--json"], world.parts), 0);
	const ghRequests = world.gh.calls.filter((call) => call.argv[0] === "api");
	assert.deepEqual(
		ghRequests.map(({ argv }) =>
			argv[1] === "graphql" ? argv[1] : argv.filter((part) => !part.startsWith("-")).at(-1),
		),
		[
			"user",
			"repos/octo/alpha",
			"repos/octo/alpha/labels",
			"repos/octo/alpha/contents/.github/limen.json",
			"repos/octo/alpha/contents/AGENTS.md",
			"repos/octo/alpha/actions/secrets?per_page=5",
			"repos/octo/alpha/contents/.github/limen.md",
			"repos/octo/alpha/commits?sha=main&per_page=100",
			"graphql",
			"repos/octo/beta",
			"repos/octo/beta/labels",
			"repos/octo/beta/contents/.github/limen.json",
			"repos/octo/beta/contents/AGENTS.md",
			"repos/octo/beta/actions/secrets?per_page=5",
			"repos/octo/beta/contents/.github/limen.md",
			"repos/octo/beta/commits?sha=main&per_page=100",
			"graphql",
		],
	);
	assert.ok(ghRequests.every((call) => !call.argv.includes("--method")));
	assert.deepEqual(github.requests, [
		"GET /repos/octo/alpha/installation",
		"GET /repos/octo/alpha/installation",
		"GET /repos/octo/beta/installation",
		"GET /repos/octo/beta/installation",
	]);
	assert.equal(ghRequests.length + github.requests.length, 21);
	assert.deepEqual(github.tokenRequests, [], "with a login of gh the doctor makes no App token");
	assert.ok(!world.gh.calls.some((call) => call.argv[0] === "label"), "the doctor creates no label");
});

test("an App that is installed on the owner but not on the repository gets the link to that installation; one not on the owner gets the install link", async () => {
	const world = machineWorld(github, { config: TWO, repositories: [repository("octo/demo"), repository("acme/tool")] });
	installBoth(github, "octo", ["alpha"]);
	github.appInstallations.push({ appId: 5101, id: 901, login: "acme", type: "Organization", repositories: [] });
	assert.equal(await dispatch(["doctor", "--repo", "octo/demo"], world.parts), 1);
	const lines = world.script.lines();
	const at = lines.indexOf("octo/demo (not in the configuration)");
	assert.ok(at > 0, world.script.shown());
	assert.deepEqual(lines.slice(at + 4, at + 12), [
		"  ✗ fail     Builder App    limen-builder-octo is installed on octo, but not on",
		"                            this repository.",
		"                            fix: Add octo/demo to the installation:",
		"                                 https://github.com/settings/installations/777",
		"  ! warning  Reviewer App   limen-reviewer-octo is installed on octo, but not on",
		"                            this repository. Reviews by code need it.",
		"                            fix: Add octo/demo to the installation:",
		"                                 https://github.com/settings/installations/778",
	]);
	assert.ok(lines.includes("  limen doctor --repo octo/demo  Run it again after the fix above."), world.script.shown());
	const organization = machineWorld(github, { config: TWO, repositories: [repository("acme/tool")] });
	github.appInstallations.push({ appId: 5101, id: 901, login: "acme", type: "Organization", repositories: [] });
	assert.equal(await dispatch(["doctor", "--repo", "acme/tool"], organization.parts), 1);
	const shown = organization.script.shown();
	assert.ok(shown.includes("https://github.com/organizations/acme/settings/installations/901"), shown);
	assert.ok(shown.includes("limen-reviewer-octo is not installed on acme."), shown);
	assert.ok(shown.includes("https://github.com/apps/limen-reviewer-octo/installations/new"), shown);
});

test("with no configuration the doctor checks no repository, fails with one line that names the file, and points to the section Install of the README", async () => {
	const world = machineWorld(github);
	assert.equal(await dispatch(["doctor"], world.parts), 1);
	const lines = world.script.lines();
	assert.deepEqual(lines.slice(8, 11), [
		"  ✗ fail     Configuration  ~/.config/limen/config.json does not exist.",
		'                            fix: Write it by hand; README.md, section "Install",',
		"                                 shows each field.",
	]);
	assert.deepEqual(lines.slice(-5), [
		"10 of 13 checks passed; 1 failed, 1 warning, 1 skipped.",
		"",
		"Next:",
		"  limen doctor  Run it again after each fix above.",
		"",
	]);
	assert.deepEqual(github.requests, []);
});

test("limen doctor --json prints the results as JSON and nothing else, and a wrong flag or name ends with exit code 2", async () => {
	const world = twoRepositories();
	assert.equal(await dispatch(["doctor", "--json"], world.parts), 0);
	const report = JSON.parse(world.script.shown());
	assert.equal(report.passed, true);
	assert.equal(report.checks[0].id, "node");
	assert.deepEqual(
		report.repositories.map((group: { repository: string; checks: unknown[] }) => group.repository),
		["octo/alpha", "octo/beta"],
	);
	assert.deepEqual(report.next, { command: "limen watch", why: "Start the loop of this machine." });
	for (const [argv, said] of [
		[["doctor", "--jsn"], "limen: Unknown option '--jsn'\n"],
		[["doctor", "extra"], "limen: Unexpected argument 'extra'. This command does not take positional arguments\n"],
		[["doctor", "--repo", "alpha"], 'limen: "alpha" is not owner/name, for example octo/alpha.\n'],
	] as const) {
		const wrong = machineWorld(github);
		assert.equal(await dispatch(argv, wrong.parts), 2);
		assert.equal(wrong.script.shown(), said);
	}
});

test("a check that needs a failed check is skipped with that reason: with no gh each repository check is skipped", async () => {
	const world = machineWorld(github, { config: TWO, apps: [] });
	world.gh.installed = false;
	assert.equal(await dispatch(["doctor", "--json"], world.parts), 1);
	const report = JSON.parse(world.script.shown());
	const gh = report.checks.find((check: { id: string }) => check.id === "gh");
	assert.deepEqual(gh, {
		id: "gh",
		title: "GitHub CLI",
		required: true,
		status: "fail",
		detail: "gh is not on PATH.",
		fix: "Install the GitHub CLI (https://cli.github.com), then run: gh auth login",
	});
	for (const group of report.repositories) {
		assert.deepEqual(
			[...new Set(group.checks.map((check: { status: string; detail: string }) => `${check.status}: ${check.detail}`))],
			[
				"skipped: It needs GitHub CLI, which failed.",
				"skipped: It needs Reach, which was skipped.",
				"skipped: It needs Builder App, which failed.",
			],
		);
	}
	assert.deepEqual(report.next, { command: "limen doctor", why: "Run it again after each fix above." });
});

test("the doctor never shows the token of the owner: not the one that gh auth token prints, and not the one that GH_TOKEN holds, as text or as JSON", async () => {
	const tokenOfTheEnvironment = "gho_tokenInTheEnvironment0123456789abcdef";
	const tokensThatReadTheLogin = (world: ReturnType<typeof twoRepositories>) =>
		world.gh.calls.filter((call) => call.argv.join(" ") === "api user").map((call) => call.environment?.GH_TOKEN ?? "");
	for (const argv of [["doctor"], ["doctor", "--json"]]) {
		const withALoginOfGh = twoRepositories();
		assert.equal(await dispatch(argv, withALoginOfGh.parts), 0);
		const [tokenThatGhPrinted = "", ...more] = tokensThatReadTheLogin(withALoginOfGh);
		assert.match(tokenThatGhPrinted, /^gho_\w+$/, "the doctor read the login with the token of gh auth token");
		assert.deepEqual(more, []);
		assert.ok(!withALoginOfGh.script.shown().includes("gho_"), withALoginOfGh.script.shown());

		const withAToken = twoRepositories();
		const environment = { ...withAToken.parts.watch.environment, GH_TOKEN: tokenOfTheEnvironment };
		const watch = { ...withAToken.parts.watch, environment };
		assert.equal(await dispatch(argv, { ...withAToken.parts, watch }), 0);
		assert.deepEqual(tokensThatReadTheLogin(withAToken), [tokenOfTheEnvironment]);
		assert.ok(!withAToken.script.shown().includes("gho_"), withAToken.script.shown());
	}
});

test("with no builder App the builder check fails with the command that creates it, and the installation checks are skipped", async () => {
	const world = machineWorld(github, { config: TWO, apps: [], repositories: [repository("octo/alpha")] });
	assert.equal(await dispatch(["doctor", "--repo", "octo/alpha", "--json"], world.parts), 1);
	const report = JSON.parse(world.script.shown());
	const builder = report.checks.find((check: { id: string }) => check.id === "builder");
	assert.equal(builder.status, "fail");
	assert.match(builder.detail, /apps\.json names no builder App\.$/);
	assert.equal(
		builder.fix,
		"limen apps create --owner octo, or copy ~/.config/limen/apps.json and the folder ~/.config/limen/keys from a machine that has the Apps",
	);
	const reviewer = report.checks.find((check: { id: string }) => check.id === "reviewer");
	assert.equal(reviewer.status, "warning");
	assert.match(reviewer.detail, /names no reviewer App\. Reviews by code need it\.$/);
	const [group] = report.repositories;
	assert.deepEqual(
		group.checks
			.filter((check: { id: string }) => check.id.endsWith("-installed"))
			.map((check: { detail: string }) => check.detail),
		["It needs Builder App, which failed.", "No reviewer App is stored on this machine."],
	);
	assert.deepEqual(report.next, {
		command: "limen apps create --owner octo",
		why: "Create the two GitHub Apps of Limen, once for each account.",
	});
	assert.deepEqual(github.requests, []);
});
