import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { COMMANDS } from "../bin/commands.ts";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { finishParameters, outcomesOf, ROLES } from "../extension/roles.ts";
import { MOST_BYTES_OF_THE_PROJECT_TEXT } from "../github/project-text.ts";
import { fixedPromptOf, MOST_BYTES_OF_THE_TEXT_OF_LIMEN } from "../host/run-folder.ts";
import { sourceFilesIn } from "./source-files.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUDGETS_ARE_SET_IN = "spec/vision.md";
const LINES_OF_ONE_SOURCE_FILE = 400;
const ROLE_COUNT = 2;
const WORDS_OF_THE_PROSE_OF_THE_PROJECT_TEXT = 100;
const BYTES_OF_A_KB = 1024;
const BYTES_OF_CONTRACT_AND_ONE_ROLE = 3 * BYTES_OF_A_KB;

const read = (...path: string[]) => readFileSync(join(root, ...path), "utf8");
const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;
const filesOfTheRepository = () =>
	execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
		cwd: root,
		env: withoutLocalGitVariables(),
		encoding: "utf8",
	})
		.split("\n")
		.filter((path) => path && existsSync(join(root, path)) && path !== "package-lock.json");

function commentsOfScript(path: string, text: string): string[] {
	const kind = path.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
	const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
	const found = new Set<string>();
	const collect = (node: ts.Node) => {
		const before = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
		const after = ts.getTrailingCommentRanges(text, node.getEnd()) ?? [];
		for (const range of [...before, ...after]) {
			found.add(text.slice(range.pos, range.end));
		}
		for (const child of node.getChildren(source)) {
			collect(child);
		}
	};
	collect(source);
	return [...found];
}

function commentsOfHashLanguage(text: string): string[] {
	const isShebang = (line: string, index: number) => index === 0 && line.startsWith("#!");
	return text.split("\n").filter((line, index) => /^\s*#/.test(line) && !isShebang(line, index));
}

function commentsOf(path: string): string[] {
	const text = read(path);
	if (/\.(ts|mjs|js)$/.test(path)) {
		return commentsOfScript(path, text);
	}
	const aScriptOfTheShell = text.startsWith("#!/bin/sh");
	if (/\.(ya?ml|sh)$/.test(path) || path.startsWith(".githooks/") || aScriptOfTheShell) {
		return commentsOfHashLanguage(text);
	}
	if (path.endsWith(".sb")) {
		return text.split("\n").filter((line) => line.includes(";"));
	}
	return [];
}

test("no file of code or configuration holds a comment", () => {
	const files = filesOfTheRepository();
	const withComments = files.flatMap((path) => commentsOf(path).map((comment) => `${path}: ${comment.slice(0, 60)}`));
	assert.deepEqual(withComments, []);
	assert.deepEqual(
		files.filter((path) => path.endsWith(".jsonc")),
		[],
		"configuration is plain JSON, which cannot hold a comment",
	);
	for (const path of files.filter((candidate) => candidate.endsWith(".json"))) {
		assert.doesNotThrow(() => JSON.parse(read(path)), `${path} is plain JSON`);
	}
});

test("the comment finder sees each kind of comment and ignores text that only looks like one", () => {
	const templateWithLookalikes = ["const text = `a // b $", "{url} /* c */`;"].join("");
	const script = ['const url = "https://example.com"; // trailing', "/** doc */", templateWithLookalikes].join("\n");
	assert.deepEqual(commentsOfScript("sample.ts", script), ["// trailing", "/** doc */"]);
	const shell = ["#!/bin/sh", "# why", "run --flag '#not'", "  # indented"].join("\n");
	assert.deepEqual(commentsOfHashLanguage(shell), ["# why", "  # indented"]);
});

const CORE_FOLDERS = ["loop", "github", "host", "extension", "apps"];
const sources = sourceFilesIn([...CORE_FOLDERS, "bin", "cli", "machine"]).filter((path) => path.endsWith(".ts"));

test("each source file stays inside its line budget", () => {
	for (const path of sources) {
		const lines = read(path).split("\n").length - 1;
		assert.ok(
			lines <= LINES_OF_ONE_SOURCE_FILE,
			`${path} has ${lines} lines; ${BUDGETS_ARE_SET_IN} allows ${LINES_OF_ONE_SOURCE_FILE}`,
		);
	}
});

const CALLS_FETCH = /\bfetch\(/;
const THE_ONE_HELPER_OF_A_REQUEST_TO_GITHUB = "apps/api.ts";

test("each HTTP request goes through the one helper with a time limit: no other source file calls fetch", () => {
	const callers = sources.filter((path) => CALLS_FETCH.test(read(path)));
	assert.deepEqual(callers, [THE_ONE_HELPER_OF_A_REQUEST_TO_GITHUB]);
	assert.match(read("apps", "api.ts"), /signal: AbortSignal\.timeout\(/);
});

const PROGRAM_STARTS = /["'](node:)?child_process["']/;
const NAMES_GIT_OR_GH_AS_A_PROGRAM = /["'`](gh|git)["'`]/;

const imports = sources.flatMap((source) =>
	ts
		.preProcessFile(read(source), true, true)
		.importedFiles.filter(({ fileName }) => fileName.startsWith("."))
		.map(({ fileName }) => ({ source, target: join(dirname(source), fileName) })),
);

function wrongImportsIn(folders: readonly string[], forbidden: readonly string[]) {
	return imports.filter(
		({ source, target }) =>
			folders.some((name) => source.startsWith(`${name}/`)) && forbidden.some((name) => target.startsWith(`${name}/`)),
	);
}

test("the direction of imports: the core imports neither cli/ nor machine/, machine/ never imports cli/, and cli/ starts no program", () => {
	assert.deepEqual(wrongImportsIn(CORE_FOLDERS, ["cli", "machine"]), []);
	assert.deepEqual(wrongImportsIn(["machine"], ["cli"]), []);
	const startsAProgram = sourceFilesIn(["cli"]).filter((path) => {
		const text = read(path);
		return PROGRAM_STARTS.test(text) || NAMES_GIT_OR_GH_AS_A_PROGRAM.test(text);
	});
	assert.deepEqual(startsAProgram, []);
	assert.ok(imports.some(({ source, target }) => source === "bin/dispatch.ts" && target.startsWith("host/")));
});

test("only doctor loads setup, by dynamic import, and nested imports resolve from their own folder", () => {
	const setup = (path: string) => /^(cli|machine)\/setup\//.test(path);
	const incoming = imports.filter(({ source, target }) => !setup(source) && setup(target));
	assert.deepEqual(incoming, [{ source: "cli/doctor.ts", target: "cli/setup/preview.ts" }]);
	assert.match(read("cli/doctor.ts"), /await import\("\.\/setup\/preview\.ts"\)/);
	assert.ok(
		imports.some(({ source, target }) => source.startsWith("cli/setup/") && target.startsWith("machine/setup/")),
	);
});

test("the table of commands holds as many commands as spec/vision.md allows, leaving help and version out", () => {
	const [, allowed] = /^\| Commands \| (\d+) \|$/m.exec(read("spec", "vision.md")) ?? [];
	const names = new Set(COMMANDS.map(({ name }) => name).filter((name) => name !== "help" && name !== "version"));
	assert.equal(
		names.size,
		Number(allowed),
		`${BUDGETS_ARE_SET_IN} allows ${allowed} commands: ${[...names].join(", ")}`,
	);
});

test("every role has a role prompt and the fields of finish, and no prompt lacks a role", () => {
	assert.equal(ROLES.length, ROLE_COUNT, `${BUDGETS_ARE_SET_IN} allows ${ROLE_COUNT} roles`);
	for (const role of ROLES) {
		assert.ok(existsSync(join(root, "prompts", "roles", `${role}.md`)), `prompts/roles/${role}.md`);
		const { properties, required } = finishParameters(role);
		assert.deepEqual(Object.keys(properties), [...required, "proposal"], `${role}: only proposal is optional`);
		assert.deepEqual(required.slice(0, 1).concat(required.slice(-1)), ["outcome", "summary"], role);
	}
	assert.deepEqual(readdirSync(join(root, "prompts", "roles")).sort(), ROLES.map((role) => `${role}.md`).sort());
});

test("the roles are a builder and a reviewer, only a reviewer gives a verdict, and finish is the one tool that each prompt names for the end", () => {
	assert.deepEqual([...ROLES], ["builder", "reviewer"]);
	assert.deepEqual(outcomesOf("builder"), ["ready", "ready-fast", "continue", "blocked", "nothing-to-do"]);
	assert.deepEqual(outcomesOf("reviewer"), ["approve", "request-changes"]);
	const givesAVerdict = ROLES.filter((role) => "verdict" in finishParameters(role).properties);
	assert.deepEqual(givesAVerdict, ["reviewer"]);
	assert.deepEqual(readdirSync(join(root, "prompts")).sort(), [
		"contract.md",
		"project.md",
		"reconsider.md",
		"reflection.md",
		"roles",
	]);
	for (const prompt of [
		read("prompts", "contract.md"),
		...ROLES.map((role) => read("prompts", "roles", `${role}.md`)),
	]) {
		assert.match(prompt, /\bfinish\b/);
		assert.doesNotMatch(prompt, /\bcall ready\b|closing steps/i);
	}
	assert.match(read("prompts", "contract.md"), /The summary of finish is plain Markdown\./);
	assert.match(read("prompts", "roles", "builder.md"), /\bsummary\b/);
	assert.match(read("prompts", "roles", "reviewer.md"), /\bverdict\b/);
});

test("both roles get the same plain writing and GitHub link rules for comments and reviews", () => {
	const contract = read("prompts", "contract.md").trim();
	assert.match(contract, /all GitHub text.*comments.*reviews.*lead with the decision, status, or question/i);
	assert.match(contract, /short, plain sentences.*no jargon.*metadata walls/i);
	assert.match(contract, /link every file path, line reference, commit and branch.*full SHA/i);
	assert.match(contract, /link every PR and issue/i);
	for (const role of ROLES) {
		assert.ok(fixedPromptOf(role).startsWith(contract));
		assert.doesNotMatch(read("prompts", "roles", `${role}.md`), /link every file path/i);
	}
});

test("both roles may repair private setup without changing the source under review", () => {
	assert.match(read("prompts", "contract.md"), /Repair setup only inside the checkout/);
	assert.match(read("prompts", "roles", "reviewer.md"), /Disposable setup is fine\. Never edit reviewed source/);
});

test("the contract and one role prompt take at most 3 KB of the 15 KB fixed prompt", () => {
	for (const role of ROLES) {
		const bytes = Buffer.byteLength(fixedPromptOf(role));
		assert.ok(bytes <= BYTES_OF_CONTRACT_AND_ONE_ROLE, `the contract and the ${role} role are ${bytes} bytes`);
	}
});

test("the two limits of the fixed prompt in the code are the rows of spec/vision.md", () => {
	const vision = read("spec", "vision.md");
	const [, ofLimen] = /^\| The fixed prompt of a run: the text that Limen writes \| (\d+) KB \|$/m.exec(vision) ?? [];
	const [, ofTheProject] =
		/^\| The fixed prompt of a run: the text of the project, .* \| (\d+) KB[ |]/m.exec(vision) ?? [];
	assert.equal(MOST_BYTES_OF_THE_TEXT_OF_LIMEN, Number(ofLimen) * BYTES_OF_A_KB);
	assert.equal(MOST_BYTES_OF_THE_PROJECT_TEXT, Number(ofTheProject) * BYTES_OF_A_KB);
});

test("the prose before the project text stays inside its word budget", () => {
	const words = wordCount(read("prompts", "project.md"));
	assert.ok(words <= WORDS_OF_THE_PROSE_OF_THE_PROJECT_TEXT, `prompts/project.md has ${words} words`);
});

test("no prompt holds the word pi or a .pi path, because the Claude bridge rewrites both in the fixed prompt", () => {
	const promptFiles = (folder: string): string[] =>
		readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? promptFiles(join(folder, entry.name)) : [join(folder, entry.name)],
		);
	const files = promptFiles("prompts");
	const rolesAndSharedPrompts = ROLES.length + 4;
	assert.equal(files.length, rolesAndSharedPrompts, `prompts/ has ${files.length} files`);
	for (const path of files) {
		const text = read(path);
		assert.doesNotMatch(text, /\bpi\b/i, `${path} holds the word pi`);
		assert.ok(!text.includes(".pi"), `${path} holds the text .pi`);
	}
});

test("Limen has no runtime dependency", () => {
	const manifest = JSON.parse(read("package.json")) as { dependencies?: Record<string, string> };
	assert.deepEqual(manifest.dependencies ?? {}, {});
});
