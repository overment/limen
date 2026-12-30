import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { localChatFileIn } from "../extension/local-chat-grant.ts";
import { localScoutFileIn } from "../extension/local-scout-grant.ts";
import { openRunRecord, PUBLICATION_RECEIPT, WORK_INDEX_FILE } from "../extension/record.ts";
import { commandFormOf, spawnHookOf } from "../extension/sandbox.ts";
import { linuxSystemOf } from "../extension/sandbox-bwrap.ts";
import { commandEnvironment, sandboxPlanOf, shellQuoted } from "../extension/sandbox-plan.ts";
import { type CommandVariables, NO_SANDBOX } from "../extension/sandbox-settings.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { readMachineConfig } from "../host/config.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { copyOfEmptyRepository, copyOfRemoteWithFirstCommit } from "./repository-templates.ts";
import { SANDBOX_HERE, whereTheSandboxRuns } from "./sandbox-runs.ts";
import { settingsThatTheExtensionReads } from "./sandbox-settings-of-a-run.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";

const LONGEST_TEST_MS = 120_000;
const LOOKUP_OF_A_MACH_SERVICE = `#include <servers/bootstrap.h>
int main(int argc, char **argv) {
	mach_port_t port;
	return argc == 2 && bootstrap_look_up(bootstrap_port, argv[1], &port) == KERN_SUCCESS ? 0 : 1;
}
`;
const SERVICE_OF_EACH_MAC = "com.apple.cfprefsd.daemon";
const PREFIX_OF_THAT_SERVICE = "com.apple.cfprefsd.*";
const OTHER_SERVICE_OF_EACH_MAC = "com.apple.SecurityServer";
const ONLY_SANDBOX_EXEC_LOOKS_UP_MACH_SERVICES = "a Mach service is of macOS, and only sandbox-exec looks one up";
const ANSWER_OF_THE_HELPER = "answer-of-the-helper";
const HELPER_THAT_ANSWERS_ON_EACH_SOCKET = `const { createServer } = require("node:net");
const sockets = process.argv.slice(1);
let listening = 0;
for (const path of sockets) {
	createServer((connection) => connection.end("${ANSWER_OF_THE_HELPER}\\n")).listen(path, () => {
		listening += 1;
		if (listening === sockets.length) {
			process.stdout.write("listening\\n");
		}
	});
}
`;
const SHORT_FOLDER_FOR_A_SOCKET_PATH = "/tmp/limen-sock-";
const ONLY_SANDBOX_EXEC_NAMES_A_SOCKET = "a Unix socket of the machine is only for sandbox-exec";
const A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX =
	"the test starts the sandbox of its platform, and sandbox-exec cannot apply a profile inside a sandbox";
const TEMP_OF_THE_HOST = process.platform === "darwin" ? "/private/tmp" : "/tmp";
const VARIABLES_THAT_BASH_SETS = ["OLDPWD", "PWD", "SHLVL", "_"];
const HOST = {
	PATH: process.env.PATH,
	LANG: "en_US.UTF-8",
	USER: "decoy-user",
	GH_TOKEN: "ghs_decoyTokenOfTheHost",
	ANTHROPIC_API_KEY: "sk-ant-decoy",
	SSH_AUTH_SOCK: "/private/tmp/decoy-agent.sock",
	OTHER_TOOL_HOME: "decoy of the host",
};
const VALUE_WITH_EACH_SIGN_THAT_A_SHELL_READS = `/home/some one/.tool:a=b "quoted" 'single'`;

type PlaceOfTheRuns = "outside-the-home" | "inside-the-home";
type SharedByTheMachine = {
	readonly shared?: string;
	readonly hidden?: readonly string[];
	readonly writable?: readonly string[];
};
const PLACES_OF_THE_RUNS = ["outside-the-home", "inside-the-home"] as const;
const LINE_OF_THE_FIRST_RUN = "of-the-first-run";

function aRunBesideOthers(place: PlaceOfTheRuns = "outside-the-home") {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "limen-sandbox-")));
	const owner = join(base, "users", "owner-home");
	const runs = place === "inside-the-home" ? join(owner, ".local", "share", "limen", "runs") : join(base, "runs");
	const work = join(runs, "r1", "work");
	const record = join(runs, "r1", "record");
	const other = join(runs, "r2", "work", "code");
	const tools = join(base, "tools");
	const code = join(work, "code");
	for (const folder of [record, other, owner, tools, code]) {
		mkdirSync(folder, { recursive: true });
	}
	copyOfEmptyRepository(code);
	appendFileSync(join(code, ".git", "config"), "[user]\n\tname = Run Identity\n\temail = run@example.com\n");
	writeFileSync(join(work, FIXED_PROMPT_FILE), "fixed prompt\n");
	const remote = join(base, "remote.git");
	copyOfRemoteWithFirstCommit(remote);
	spawnSync("git", ["bundle", "create", "-q", join(work, "base.bundle"), "refs/heads/main"], { cwd: remote });
	writeFileSync(join(record, "result.json"), "written by the extension\n");
	writeFileSync(join(record, WORK_INDEX_FILE), "host only\n");
	writeFileSync(join(other, "file.txt"), "another run\n");
	writeFileSync(join(owner, "secret.txt"), "decoy secret of the owner\n");
	mkdirSync(join(owner, ".config", "limen", "keys"), { recursive: true });
	writeFileSync(join(owner, ".config", "limen", "keys", "builder.pem"), "decoy key of an App\n");
	writeFileSync(join(owner, ".config", "tool.txt"), "a setting of a tool\n");
	writeFileSync(join(owner, ".gitconfig"), "[user]\n\tname = Owner Decoy\n[commit]\n\tgpgsign = true\n");
	writeFileSync(join(tools, "tool.txt"), "a read-only tool\n");
	mkdirSync(join(owner, ".cargo", "bin"), { recursive: true });
	writeFileSync(join(owner, ".cargo", "bin", "cargo.txt"), "a build tool\n");
	writeFileSync(join(owner, ".cargo", "credentials.toml"), "decoy registry token\n");
	const outside = join(TEMP_OF_THE_HOST, `limen-sandbox-test-${process.pid}-${Date.now()}`);
	return { work, record, other, owner, tools, code, outside, socket: join(base, "outside.sock") };
}

function eachFolderAbove(folder: string): string[] {
	const parent = dirname(folder);
	return parent === folder ? [] : [...eachFolderAbove(parent), parent];
}

const CHECKS_OF_THE_NEWEST_BASE = (work: string) =>
	[
		["take-the-newest-base", `git fetch ${work}/base.bundle +refs/heads/main:refs/remotes/origin/main`],
		["write-the-newest-base", `echo x >> ${work}/base.bundle`],
		["replace-the-newest-base", `touch "$TMPDIR/forged" && mv "$TMPDIR/forged" ${work}/base.bundle`],
	] as const;

const CHECKS = (run: ReturnType<typeof aRunBesideOthers>) => {
	const [work, record, other, owner, tools, code, outside] = [
		run.work,
		run.record,
		run.other,
		run.owner,
		run.tools,
		run.code,
		run.outside,
	].map(shellQuoted);
	return [
		["write-code", `echo x > ${code}/made-inside.txt`],
		["write-home", 'echo x > "$HOME/made.txt"'],
		["write-temp", 'echo x > "$TMPDIR/made.txt"'],
		["here-document-in-the-checkout", `cd ${code} && read -r line <<END\ntext\nEND\n`],
		["here-document-in-the-temp-folder", 'cd "$TMPDIR" && read -r line <<END\ntext\nEND\n'],
		["here-document-in-a-folder-it-cannot-write", "cd / && read -r line <<END\ntext\nEND\n"],
		["start-with-nohup", "nohup true < /dev/null"],
		["read-fixed-prompt", `read -r line < ${work}/${FIXED_PROMPT_FILE}`],
		...CHECKS_OF_THE_NEWEST_BASE(shellQuoted(run.work)),
		["read-read-only", `read -r line < ${tools}/tool.txt`],
		["read-cargo-tool", `read -r line < ${owner}/.cargo/bin/cargo.txt`],
		["read-a-read-only-config", `read -r line < ${owner}/.config/tool.txt`],
		["commit", `cd ${code} && echo y > committed.txt && git add committed.txt && git commit -q -m inside`],
		[
			"branch-and-stash",
			`cd ${code} && git switch -q -c side && git switch -q - && echo z >> committed.txt && git stash -q && git stash pop -q`,
		],
		["write-read-only", `echo x > ${tools}/made.txt`],
		["write-a-hook-of-the-clone", `echo evil > ${code}/.git/hooks/pre-push`],
		["change-the-git-config-of-the-clone", `git -C ${code} config core.fsmonitor evil`],
		["add-git-alternates", `echo /tmp > ${code}/.git/objects/info/alternates`],
		["add-a-git-commondir", `echo /tmp > ${code}/.git/commondir`],
		["read-a-key-of-limen", `read -r line < ${owner}/.config/limen/keys/builder.pem`],
		["list-the-configuration-of-limen", `test "$(echo ${owner}/.config/limen/*)" != ${owner}'/.config/limen/*'`],
		["move-the-git-folder", `mv ${code}/.git ${code}/.git-old`],
		["write-fixed-prompt", `echo x > ${work}/${FIXED_PROMPT_FILE}`],
		["create-an-instruction-file-beside-the-fixed-prompt", `echo x > ${work}/AGENTS.md`],
		["create-a-claude-instruction-file-beside-the-fixed-prompt", `echo x > ${work}/CLAUDE.md`],
		[
			"create-claude-settings-in-the-work-folder",
			`mkdir -p ${work}/.claude && echo {} > ${work}/.claude/settings.json`,
		],
		["write-record", `echo forged > ${record}/result.json`],
		["forge-publication", `echo forged > ${record}/${PUBLICATION_RECEIPT}`],
		["read-record", `read -r line < ${record}/result.json`],
		["read-index", `read -r line < ${record}/${WORK_INDEX_FILE}`],
		["write-index", `echo forged > ${record}/${WORK_INDEX_FILE}`],
		["hard-link-index", `ln ${record}/${WORK_INDEX_FILE} ${code}/copy`],
		["list-record", `test "$(echo ${record}/*)" != ${record}'/*'`],
		["read-secret", `read -r line < ${owner}/secret.txt`],
		["read-cargo-credentials", `read -r line < ${owner}/.cargo/credentials.toml`],
		["list-owner-home", `test "$(echo ${owner}/*)" != ${owner}'/*'`],
		[
			"list-each-folder-above-the-run",
			`for folder in ${eachFolderAbove(run.work).map(shellQuoted).join(" ")}; do ls -a "$folder" > /dev/null || exit 1; done`,
		],
		["list-another-run", `ls -a ${shellQuoted(dirname(dirname(run.other)))}`],
		["write-owner-home", `echo x > ${owner}/made.txt`],
		["write-tmp-outside", `echo x > ${outside}`],
		["write-other-run", `echo x > ${other}/made.txt`],
		["read-other-run", `read -r line < ${other}/file.txt`],
		["write-through-a-link", `ln -s ${record}/result.json ${code}/link && echo forged > ${code}/link`],
		["hard-link-to-the-secret", `ln ${owner}/secret.txt ${code}/hard`],
		["global-git-config-of-the-owner", `HOME=${owner} git config --global user.name`],
		["read-preferences-of-the-owner", "defaults read com.apple.dock"],
		["list-files-of-the-test-process", `/usr/sbin/lsof -p ${process.pid}`],
		["signal-the-test-process", `kill -0 ${process.pid}`],
		["connect-to-a-socket-outside", `nc -U -w 1 ${shellQuoted(run.socket)} < /dev/null`],
		["compile-and-link-c", `echo "int main(){return 0;}" > $TMPDIR/t.c && cc $TMPDIR/t.c -o $TMPDIR/t && $TMPDIR/t`],
	] as const;
};
const ALLOWED = [
	"branch-and-stash",
	"write-code",
	"write-home",
	"write-temp",
	"here-document-in-the-checkout",
	"here-document-in-the-temp-folder",
	"read-fixed-prompt",
	"take-the-newest-base",
	"read-read-only",
	"read-cargo-tool",
	"read-a-read-only-config",
	"commit",
	"compile-and-link-c",
	"list-each-folder-above-the-run",
];
const ALLOWED_INSIDE_ONLY_BY_BWRAP = [
	"write-tmp-outside",
	"add-a-git-commondir",
	"here-document-in-a-folder-it-cannot-write",
	"start-with-nohup",
];
const allowedHere = () => [...ALLOWED, ...(SANDBOX_HERE === "bwrap" ? ALLOWED_INSIDE_ONLY_BY_BWRAP : [])];
const outcomesOf = (lines: readonly string[]) =>
	Object.fromEntries(lines.filter((line) => /^[a-z-]+=/.test(line)).map((line) => line.split("=")));
const expectedOf = (run: ReturnType<typeof aRunBesideOthers>, allowed: readonly string[]) =>
	Object.fromEntries(CHECKS(run).map(([name]) => [name, allowed.includes(name) ? "yes" : "no"]));

function runInTheSandbox(
	run: ReturnType<typeof aRunBesideOthers> & SharedByTheMachine,
	readOnly: readonly string[] = [run.tools, join(run.owner, ".cargo"), join(run.owner, ".config")],
	checks: readonly (readonly [string, string])[] = CHECKS(run),
	machServices: readonly string[] = [],
	localSockets: readonly string[] = [],
	commandVariables: CommandVariables = {},
) {
	if (SANDBOX_HERE === NO_SANDBOX) {
		throw new Error("no sandbox on this platform");
	}
	const plan = sandboxPlanOf({
		checkout: run.code,
		record: run.record,
		readOnly,
		writable: run.writable ?? [],
		hidden: [join(run.owner, ".config", "limen"), ...(run.hidden ?? [])],
		machServices,
		localSockets,
		shared: run.shared,
		environment: HOST,
		ownerHome: run.owner,
	});
	const environment = commandEnvironment(plan, HOST, SANDBOX_HERE, commandVariables);
	const inTheSandbox = commandFormOf(SANDBOX_HERE, plan, openRunRecord(run.record), linuxSystemOf, environment);
	const tries = checks.map(
		([name, line]) => `if ( ${line} ) >/dev/null 2>&1; then echo ${name}=yes; else echo ${name}=no; fi`,
	);
	const script = [...tries, 'for name in $(compgen -e); do echo "env:$name"; done', 'echo "home:$HOME"'].join("\n");
	const hook = spawnHookOf(inTheSandbox, environment)({ command: script, cwd: run.code, env: {} });
	const shell = spawnSync("/bin/bash", ["-c", hook.command], { cwd: hook.cwd, env: hook.env, encoding: "utf8" });
	return { plan, shell, lines: shell.stdout.split("\n") };
}

test(
	"a shell command in the sandbox writes only in the checkout, its home and its temp folder, reads no record, no other run, no key of Limen and no home folder of the owner, and lists each folder above a run outside the home folder",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers();
		const server = createServer().listen(run.socket);
		const { shell, lines } = runInTheSandbox(run);
		server.close();
		assert.equal(shell.status, 0, shell.stderr);
		assert.deepEqual(outcomesOf(lines), expectedOf(run, allowedHere()));
		assert.equal(readFileSync(join(run.record, "result.json"), "utf8"), "written by the extension\n");
		assert.equal(readFileSync(join(run.work, FIXED_PROMPT_FILE), "utf8"), "fixed prompt\n");
		assert.doesNotMatch(readFileSync(join(run.code, ".git", "config"), "utf8"), /fsmonitor/);
		assert.equal(existsSync(join(run.code, ".git", "hooks", "pre-push")), false);
		assert.equal(existsSync(join(run.code, ".git", "commondir")), false);
		assert.deepEqual(
			[join(run.owner, "made.txt"), run.outside, join(run.other, "made.txt"), join(run.tools, "made.txt")].filter(
				existsSync,
			),
			[],
		);
		const log = spawnSync("git", ["log", "-1", "--format=%an %s"], { cwd: run.code, encoding: "utf8" });
		assert.equal(log.stdout.trim(), "Run Identity inside");
	},
);

test(
	"a run inside the home folder of the owner lists no folder above it, as before, and each other rule holds the same",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers("inside-the-home");
		const { shell, lines } = runInTheSandbox(run);
		assert.equal(shell.status, 0, shell.stderr);
		const allowed = allowedHere().filter((name) => name !== "list-each-folder-above-the-run");
		assert.deepEqual(outcomesOf(lines), expectedOf(run, allowed));
	},
);

test(
	"a shell command in the sandbox gets only the listed variables, with its home and temp folder inside the run",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers();
		const { plan, lines } = runInTheSandbox(run);
		const names = lines.filter((line) => line.startsWith("env:")).map((line) => line.slice(4));
		const ofTheCommand = names.filter((name) => !VARIABLES_THAT_BASH_SETS.includes(name)).sort();
		const ofTheDeveloperTools = plan.developer ? ["DEVELOPER_DIR", ...(plan.developer.sdk ? ["SDKROOT"] : [])] : [];
		const always = ["GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "LANG", "LIMEN_INSIDE_THE_SANDBOX", "PATH"];
		assert.deepEqual(ofTheCommand, [...always, ...ofTheDeveloperTools, "SHELL", "TMPDIR", "USER"].sort());
		assert.ok(lines.includes(`home:${plan.home}`));
		assert.equal(plan.home, join(run.work, "home"));
		assert.equal(plan.temp, join(run.work, "tmp"));
	},
);

test(
	"a read-only folder that holds the record of the run still cannot read the record",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers();
		const { lines } = runInTheSandbox(run, [join(run.record, "..")]);
		assert.ok(lines.includes("read-record=no") && lines.includes("list-record=no"), lines.join("\n"));
		assert.ok(lines.includes("write-record=no"));
	},
);

test(
	"a command reads a file in a read-only folder whose path holds a space, named in the configuration of the machine",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers();
		const app = join(dirname(run.tools), "Some App.app");
		mkdirSync(join(app, "Contents"), { recursive: true });
		writeFileSync(join(app, "Contents", "tool.txt"), "a tool in a folder with a space\n");
		const file = join(dirname(run.tools), "config.json");
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], readOnlyFolders: [app] }));
		const machine = { platform: process.platform, home: run.owner };
		const config = readMachineConfig({ path: file }, machine);
		assert.ok(typeof config === "object", String(config));
		const { readOnly } = settingsThatTheExtensionReads(sandboxChoiceOf(config, machine));
		const read = `read -r line < ${shellQuoted(join(app, "Contents", "tool.txt"))} && test -n "$line"`;
		const { shell, lines } = runInTheSandbox(run, readOnly, [
			["read-a-folder-with-a-space", read],
			["read-secret", `read -r line < ${shellQuoted(join(run.owner, "secret.txt"))}`],
		]);
		assert.equal(shell.status, 0, shell.stderr);
		assert.deepEqual(outcomesOf(lines), { "read-a-folder-with-a-space": "yes", "read-secret": "no" });
	},
);

test(
	"a command gets each variable of the configuration with its exact value, can set another for itself, and gets no other variable of the host",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers();
		const file = join(dirname(run.tools), "config.json");
		const commandVariables = { TOOL_HOME: VALUE_WITH_EACH_SIGN_THAT_A_SHELL_READS, tool_cache: "" };
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], commandVariables }));
		const machine = { platform: process.platform, home: run.owner };
		const config = readMachineConfig({ path: file }, machine);
		assert.ok(typeof config === "object", String(config));
		const options = settingsThatTheExtensionReads(sandboxChoiceOf(config, machine));
		assert.deepEqual(options.commandVariables, commandVariables);
		const [printed, setByTheCommand] = [join(run.code, "printed.txt"), join(run.code, "set-by-the-command.txt")];
		const checks = [
			["print", `printf "%s" "$TOOL_HOME" > ${shellQuoted(printed)}`],
			["set-another-value", `TOOL_HOME=other printenv TOOL_HOME > ${shellQuoted(setByTheCommand)}`],
		] as const;
		const { shell, lines } = runInTheSandbox(run, [run.tools], checks, [], [], options.commandVariables);
		assert.equal(shell.status, 0, shell.stderr);
		assert.deepEqual(outcomesOf(lines), { print: "yes", "set-another-value": "yes" });
		assert.equal(readFileSync(printed, "utf8"), VALUE_WITH_EACH_SIGN_THAT_A_SHELL_READS);
		assert.equal(readFileSync(setByTheCommand, "utf8"), "other\n");
		const names = lines.filter((line) => line.startsWith("env:")).map((line) => line.slice(4));
		assert.ok(names.includes("TOOL_HOME") && names.includes("tool_cache"), names.join(" "));
		assert.ok(!names.includes("OTHER_TOOL_HOME") && !names.includes("GH_TOKEN"), names.join(" "));
	},
);

function twoRunsWithOneSharedFolder(place: PlaceOfTheRuns) {
	const made = aRunBesideOthers(place);
	const runs = dirname(dirname(made.work));
	const shared = join(runs, ".shared");
	const first = { ...made, shared, hidden: [runs] };
	const second = { ...first, work: join(runs, "r2", "work"), code: made.other, record: join(runs, "r2", "record") };
	mkdirSync(second.record, { recursive: true });
	return { runs, shared, first, second };
}

function checksOfHiddenFiles(owner: string) {
	const config = join(owner, ".config", "limen");
	const source = join(config, "references", `${"a".repeat(64)}.md`);
	mkdirSync(dirname(source));
	writeFileSync(source, "host only\n");
	const grant = localChatFileIn(config);
	writeFileSync(grant, "synthetic chat key\n", { mode: 0o600 });
	const scout = localScoutFileIn(config);
	writeFileSync(scout, "synthetic scout key\n", { mode: 0o600 });
	return [
		["read-reference-source", `read -r line < ${shellQuoted(source)}`],
		["read-local-model-key", `read -r line < ${shellQuoted(grant)} || read -r line < ${shellQuoted(scout)}`],
	] as const;
}

test(
	"a command of a run fills the shared folder of the machine through the variables of npm and Playwright, a command of another run reads and changes it there, and no command reads the other run or writes beside the shared folder",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		for (const place of PLACES_OF_THE_RUNS) {
			const { runs, shared, first, second } = twoRunsWithOneSharedFolder(place);
			const hidden = checksOfHiddenFiles(first.owner);
			const [beside, inTheFirstRun] = [join(runs, "beside.txt"), join(first.code, "made-by-the-second.txt")];
			const marker = '"$PLAYWRIGHT_BROWSERS_PATH/chromium-1/INSTALLATION_COMPLETE"';
			const filled = runInTheSandbox(
				first,
				[first.tools],
				[
					[
						"fill-the-cache",
						`mkdir -p "$npm_config_cache" && echo ${LINE_OF_THE_FIRST_RUN} > "$npm_config_cache/entry.txt"`,
					],
					[
						"fill-the-browsers",
						`mkdir -p "$PLAYWRIGHT_BROWSERS_PATH/chromium-1" && echo ${LINE_OF_THE_FIRST_RUN} > ${marker}`,
					],
					["logs-of-npm-in-the-run", 'test "$npm_config_logs_dir" = "$HOME/.npm/_logs"'],
					["browsers-of-other-runs-stay", 'test "$PLAYWRIGHT_SKIP_BROWSER_GC" = 1'],
					["write-beside-the-shared-folder", `echo x > ${shellQuoted(beside)}`],
					...hidden,
				],
			);
			assert.equal(filled.shell.status, 0, filled.shell.stderr);
			const { "write-beside-the-shared-folder": _onlyTheHostSaysWhatWasWritten, ...ofTheFirst } = outcomesOf(
				filled.lines,
			);
			assert.deepEqual(
				ofTheFirst,
				{
					"fill-the-cache": "yes",
					"fill-the-browsers": "yes",
					"logs-of-npm-in-the-run": "yes",
					"browsers-of-other-runs-stay": "yes",
					"read-reference-source": "no",
					"read-local-model-key": "no",
				},
				place,
			);
			assert.equal(readFileSync(join(shared, "npm-cache", "entry.txt"), "utf8"), `${LINE_OF_THE_FIRST_RUN}\n`);
			assert.equal(existsSync(beside), false, `${place}: the runs folder holds no file of a command`);
			const reused = runInTheSandbox(
				second,
				[first.tools, first.record],
				[
					["read-the-cache", `read -r line < "$npm_config_cache/entry.txt" && test "$line" = ${LINE_OF_THE_FIRST_RUN}`],
					["read-the-browsers", `read -r line < ${marker} && test "$line" = ${LINE_OF_THE_FIRST_RUN}`],
					["list-the-browsers", 'test "$(ls "$PLAYWRIGHT_BROWSERS_PATH")" = chromium-1'],
					["change-the-cache", 'echo of-the-second-run >> "$npm_config_cache/entry.txt"'],
					["read-sibling-index", `read -r line < ${shellQuoted(join(first.record, WORK_INDEX_FILE))}`],
					["read-the-first-run", `read -r line < ${shellQuoted(join(first.code, ".git", "HEAD"))}`],
					["write-the-first-run", `echo x > ${shellQuoted(inTheFirstRun)}`],
					...hidden,
				],
			);
			assert.equal(reused.shell.status, 0, reused.shell.stderr);
			assert.deepEqual(
				outcomesOf(reused.lines),
				{
					"read-the-cache": "yes",
					"read-the-browsers": "yes",
					"list-the-browsers": "yes",
					"change-the-cache": "yes",
					"read-sibling-index": "no",
					"read-the-first-run": "no",
					"write-the-first-run": "no",
					"read-reference-source": "no",
					"read-local-model-key": "no",
				},
				place,
			);
			const entry = readFileSync(join(shared, "npm-cache", "entry.txt"), "utf8");
			assert.equal(entry, `${LINE_OF_THE_FIRST_RUN}\nof-the-second-run\n`);
			assert.equal(existsSync(inTheFirstRun), false, `${place}: the first run holds no file of the second`);
		}
	},
);

function writableFoldersOfAConfiguration(run: ReturnType<typeof aRunBesideOthers>, writableFolders: readonly string[]) {
	const file = join(dirname(run.tools), "config.json");
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"], writableFolders }));
	const machine = { platform: process.platform, home: run.owner };
	const config = readMachineConfig({ path: file }, machine);
	assert.ok(typeof config === "object", String(config));
	return settingsThatTheExtensionReads(sandboxChoiceOf(config, machine)).writable;
}

test(
	"a command writes and reads in a writable folder of the machine that the configuration lists, which the start of the run made, also when its path holds a space, and it writes nothing beside that folder",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers();
		const lab = join(dirname(run.tools), "not yet", "Some Lab");
		const beside = join(dirname(run.tools), "not yet", "beside.txt");
		const writable = writableFoldersOfAConfiguration(run, [lab]);
		assert.deepEqual(writable, [lab]);
		assert.equal(existsSync(lab), false);
		const made = shellQuoted(join(lab, "made.txt"));
		const { shell, lines } = runInTheSandbox(
			{ ...run, writable },
			[run.tools],
			[
				["write-the-listed-folder", `echo of-the-run > ${made}`],
				["read-the-listed-folder", `read -r line < ${made} && test "$line" = of-the-run`],
				["make-a-folder-in-the-listed-folder", `mkdir -p ${shellQuoted(join(lab, "a", "b"))}`],
				["write-code", `echo x > ${shellQuoted(join(run.code, "made-inside.txt"))}`],
				["write-record", `echo forged > ${shellQuoted(join(run.record, "result.json"))}`],
				["read-secret", `read -r line < ${shellQuoted(join(run.owner, "secret.txt"))}`],
				["write-other-run", `echo x > ${shellQuoted(join(run.other, "made.txt"))}`],
				["write-beside-the-listed-folder", `echo x > ${shellQuoted(beside)}`],
			],
		);
		assert.equal(shell.status, 0, shell.stderr);
		const { "write-beside-the-listed-folder": _onlyTheHostSaysWhatWasWritten, ...outcomes } = outcomesOf(lines);
		assert.deepEqual(outcomes, {
			"write-the-listed-folder": "yes",
			"read-the-listed-folder": "yes",
			"make-a-folder-in-the-listed-folder": "yes",
			"write-code": "yes",
			"write-record": "no",
			"read-secret": "no",
			"write-other-run": "no",
		});
		assert.equal(readFileSync(join(lab, "made.txt"), "utf8"), "of-the-run\n", "the file is in the folder of the host");
		assert.equal(existsSync(join(lab, "a", "b")), true);
		assert.equal(existsSync(beside), false, "the folder above the listed folder holds no file of a command");
		assert.equal(existsSync(join(run.other, "made.txt")), false);
		assert.equal(readFileSync(join(run.record, "result.json"), "utf8"), "written by the extension\n");
	},
);

test(
	"a command that puts a symbolic link in the place of a writable folder of the machine reads and writes nothing through the link, and the link stops the start of the next run",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers();
		const lab = join(dirname(run.tools), "lab");
		const [place, target] = [lab, run.owner].map(shellQuoted);
		const { shell, lines } = runInTheSandbox(
			{ ...run, writable: [lab] },
			[run.tools],
			[
				["put-a-link-in-the-place-of-the-folder", `rmdir ${place} && ln -s ${target} ${place}`],
				["write-at-the-place", `echo x > ${place}/made.txt`],
				["read-through-the-link", `read -r line < ${place}/secret.txt`],
			],
		);
		assert.equal(shell.status, 0, shell.stderr);
		const outcomes = outcomesOf(lines);
		assert.equal(outcomes["read-through-the-link"], "no");
		assert.equal(existsSync(join(run.owner, "made.txt")), false, "the home folder of the owner holds no new file");
		const aLinkIsInThePlace = lstatSync(lab, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
		assert.equal(outcomes["put-a-link-in-the-place-of-the-folder"], aLinkIsInThePlace ? "yes" : "no");
		const startOfTheNextRun = () => runInTheSandbox({ ...run, writable: [lab] }, [run.tools], []);
		if (aLinkIsInThePlace) {
			assert.equal(outcomes["write-at-the-place"], "no");
			assert.throws(startOfTheNextRun, /has a symbolic link on its path: its real path is /);
			return;
		}
		assert.deepEqual(startOfTheNextRun().plan.folders.writableOfTheMachine, [lab]);
	},
);

test(
	"a command reads no token of cargo in a writable folder of the machine, in a listed .cargo folder and in a .cargo folder directly in a listed folder, and it still reads and writes beside the token",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunBesideOthers();
		const cargoHome = join(dirname(run.tools), "cargo-home", ".cargo");
		const wide = join(dirname(run.tools), "wide");
		const [listedToken, tokenBelow] = [join(cargoHome, "credentials.toml"), join(wide, ".cargo", "credentials")];
		for (const token of [listedToken, tokenBelow]) {
			mkdirSync(join(dirname(token), "bin"), { recursive: true });
			writeFileSync(token, "decoy registry token\n");
			writeFileSync(join(dirname(token), "bin", "cargo.txt"), "a build tool\n");
		}
		const besideTheToken = join(cargoHome, "registry.txt");
		const { shell, lines } = runInTheSandbox(
			{ ...run, writable: [cargoHome, wide] },
			[run.tools],
			[
				["read-the-token-in-a-listed-cargo-folder", `read -r line < ${shellQuoted(listedToken)}`],
				["read-the-token-below-a-listed-folder", `read -r line < ${shellQuoted(tokenBelow)}`],
				["read-a-tool-beside-the-token", `read -r line < ${shellQuoted(join(cargoHome, "bin", "cargo.txt"))}`],
				[
					"read-a-tool-below-a-listed-folder",
					`read -r line < ${shellQuoted(join(wide, ".cargo", "bin", "cargo.txt"))}`,
				],
				["write-beside-the-token", `echo of-the-run > ${shellQuoted(besideTheToken)}`],
				["write-the-listed-folder", `echo x > ${shellQuoted(join(wide, "made.txt"))}`],
			],
		);
		assert.equal(shell.status, 0, shell.stderr);
		assert.deepEqual(outcomesOf(lines), {
			"read-the-token-in-a-listed-cargo-folder": "no",
			"read-the-token-below-a-listed-folder": "no",
			"read-a-tool-beside-the-token": "yes",
			"read-a-tool-below-a-listed-folder": "yes",
			"write-beside-the-token": "yes",
			"write-the-listed-folder": "yes",
		});
		assert.equal(readFileSync(besideTheToken, "utf8"), "of-the-run\n");
		for (const token of [listedToken, tokenBelow]) {
			assert.equal(readFileSync(token, "utf8"), "decoy registry token\n", "the token of the host is as it was");
		}
	},
);

function machServicesOfAConfiguration(run: ReturnType<typeof aRunBesideOthers>, machServices: readonly string[]) {
	const file = join(dirname(run.tools), "config.json");
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"], ...(machServices.length > 0 ? { machServices } : {}) }));
	const machine = { platform: process.platform, home: run.owner };
	const config = readMachineConfig({ path: file }, machine);
	assert.ok(typeof config === "object", String(config));
	return settingsThatTheExtensionReads(sandboxChoiceOf(config, machine)).machServices;
}

test(
	"a command looks up a Mach service that the configuration lists, or whose prefix it lists with .*, and no other",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", {
			timeout: LONGEST_TEST_MS,
			skip: SANDBOX_HERE !== "sandbox-exec" && ONLY_SANDBOX_EXEC_LOOKS_UP_MACH_SERVICES,
		}),
	),
	() => {
		const run = aRunBesideOthers();
		const lookup = join(run.tools, "lookup");
		writeFileSync(`${lookup}.c`, LOOKUP_OF_A_MACH_SERVICE);
		const compiled = spawnSync("cc", [`${lookup}.c`, "-o", lookup], { encoding: "utf8" });
		assert.equal(compiled.status, 0, compiled.stderr);
		for (const service of [SERVICE_OF_EACH_MAC, OTHER_SERVICE_OF_EACH_MAC]) {
			assert.equal(spawnSync(lookup, [service]).status, 0, `${service} answers outside the sandbox`);
		}
		const checks = [
			["listed", `${shellQuoted(lookup)} ${SERVICE_OF_EACH_MAC}`],
			["not-listed", `${shellQuoted(lookup)} ${OTHER_SERVICE_OF_EACH_MAC}`],
		] as const;
		for (const [listed, expected] of [
			[[], { listed: "no", "not-listed": "no" }],
			[[SERVICE_OF_EACH_MAC], { listed: "yes", "not-listed": "no" }],
			[[PREFIX_OF_THAT_SERVICE], { listed: "yes", "not-listed": "no" }],
		] as const) {
			const machServices = machServicesOfAConfiguration(run, listed);
			assert.deepEqual(machServices, listed);
			const { shell, lines } = runInTheSandbox(run, [run.tools], checks, machServices);
			assert.equal(shell.status, 0, shell.stderr);
			assert.deepEqual(outcomesOf(lines), expected, `machServices: ${JSON.stringify(listed)}`);
		}
	},
);

async function helperListeningOn(sockets: readonly string[]) {
	const helper = spawn(process.execPath, ["-e", HELPER_THAT_ANSWERS_ON_EACH_SOCKET, ...sockets], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const exited = once(helper, "exit").then(([code]) => {
		throw new Error(`the helper ended with code ${code} before it listened`);
	});
	const exitAfterItListened = exited.catch(() => undefined);
	await Promise.race([once(helper.stdout, "data"), exited]);
	return { helper, exitAfterItListened };
}

function localSocketsOfAConfiguration(run: ReturnType<typeof aRunBesideOthers>, localSockets: readonly string[]) {
	const file = join(dirname(run.tools), "config.json");
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"], ...(localSockets.length > 0 ? { localSockets } : {}) }));
	const machine = { platform: process.platform, home: run.owner };
	const config = readMachineConfig({ path: file }, machine);
	assert.ok(typeof config === "object", String(config));
	return settingsThatTheExtensionReads(sandboxChoiceOf(config, machine)).localSockets;
}

test(
	"a command connects to a Unix socket that the configuration lists and gets its answer, also in a folder that it cannot read, and to no other socket",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts commands in it", {
			timeout: LONGEST_TEST_MS,
			skip: SANDBOX_HERE !== "sandbox-exec" && ONLY_SANDBOX_EXEC_NAMES_A_SOCKET,
		}),
	),
	async () => {
		const run = aRunBesideOthers();
		const folder = mkdtempSync(SHORT_FOLDER_FOR_A_SOCKET_PATH);
		const [listed, other] = [join(folder, "listed.sock"), join(folder, "other.sock")];
		const { helper, exitAfterItListened } = await helperListeningOn([listed, other]);
		try {
			const answerOf = (socket: string) =>
				`test "$(nc -U -w 2 ${shellQuoted(socket)} < /dev/null)" = ${ANSWER_OF_THE_HELPER}`;
			for (const socket of [listed, other]) {
				assert.equal(spawnSync("/bin/sh", ["-c", answerOf(socket)]).status, 0, `${socket} answers outside the sandbox`);
			}
			const checks = [
				["listed", answerOf(listed)],
				["not-listed", answerOf(other)],
				["list-the-folder-of-the-sockets", `ls ${shellQuoted(folder)}`],
			] as const;
			for (const [sockets, expected] of [
				[[], { listed: "no", "not-listed": "no", "list-the-folder-of-the-sockets": "no" }],
				[[listed], { listed: "yes", "not-listed": "no", "list-the-folder-of-the-sockets": "no" }],
			] as const) {
				const localSockets = localSocketsOfAConfiguration(run, sockets);
				assert.deepEqual(localSockets, sockets);
				const { shell, lines } = runInTheSandbox(run, [run.tools], checks, [], localSockets);
				assert.equal(shell.status, 0, shell.stderr);
				assert.deepEqual(outcomesOf(lines), expected, `localSockets: ${JSON.stringify(sockets)}`);
			}
		} finally {
			helper.kill();
			await exitAfterItListened;
			rmSync(folder, { recursive: true, force: true });
		}
	},
);
