import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { editOperations, readOperations, writeOperations } from "../extension/guarded-files.ts";
import { guardOf, realPathOf } from "../extension/path-guard.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const PLATFORMS_WITH_AN_OPEN_THAT_REFUSES_A_LINK_ON_THE_PATH = ["darwin", "linux"];
const ON_MACOS_OR_LINUX = {
	skip: PLATFORMS_WITH_AN_OPEN_THAT_REFUSES_A_LINK_ON_THE_PATH.includes(process.platform)
		? false
		: "the file tools open with O_NOFOLLOW_ANY of macOS, or step by step through /proc/self/fd of Linux",
};

function folders() {
	const base = realpathSync(tempFolderOfATest("limen-guard-"));
	const work = join(base, "work");
	const code = join(work, "code");
	const outside = join(base, "outside");
	mkdirSync(join(code, "src"), { recursive: true });
	mkdirSync(outside);
	writeFileSync(join(work, FIXED_PROMPT_FILE), "fixed prompt\n");
	writeFileSync(join(code, "src", "a.txt"), "inside\n");
	writeFileSync(join(outside, "secret.txt"), "decoy secret\n");
	writeFileSync(join(work, "beside.txt"), "beside the prompt\n");
	symlinkSync(join(outside, "secret.txt"), join(code, "link-to-secret"));
	symlinkSync(outside, join(code, "link-to-outside"));
	symlinkSync(join(outside, "new.txt"), join(code, "dangling"));
	symlinkSync(join(code, "src"), join(code, "link-inside"));
	const fixedPrompt = join(work, FIXED_PROMPT_FILE);
	return { base, work, code, outside, fixedPrompt };
}

test("only virtual handles are reserved when the checkout is under /references", () => {
	const work = "/references/runs/guest/work";
	const code = join(work, "code");
	const prompt = join(work, FIXED_PROMPT_FILE);
	const read = guardOf([code, prompt], "read");
	const write = guardOf([code], "write and edit", [join(code, ".git")]);
	const file = join(code, "cargo-reuse.md");
	assert.equal(read(prompt), prompt);
	assert.equal(read(file), file);
	assert.equal(write(file), file);
	assert.throws(() => write(prompt), /outside/);
	assert.throws(() => write(join(code, ".git", "config")), /may not change/);
	for (const guard of [read, write]) {
		assert.throws(() => guard("/references/cargo-reuse.md"), /not available/);
		assert.throws(() => guard("/references/runs/../cargo-reuse.md"), /not available/);
		assert.throws(() => guard("/references/runs/other/record/sandbox.json"), /outside/);
	}
});

test("a real path resolves each link, and a missing tail keeps its names", () => {
	const { code, outside } = folders();
	assert.equal(realPathOf(join(code, "link-to-outside", "secret.txt")), join(outside, "secret.txt"));
	assert.equal(realPathOf(join(code, "src", "new", "file.txt")), join(code, "src", "new", "file.txt"));
	assert.equal(realPathOf(join(code, "src", "..", "..", "beside.txt")), join(code, "..", "beside.txt"));
});

test("the read guard opens the checkout and the fixed prompt, and refuses a link that points outside, a path above, and the folder beside", () => {
	const { code, outside, fixedPrompt, work } = folders();
	const guard = guardOf([code, fixedPrompt], "the read tool");
	assert.equal(guard(join(code, "src", "a.txt")), join(code, "src", "a.txt"));
	assert.equal(guard(join(code, "link-inside", "a.txt")), join(code, "src", "a.txt"));
	assert.equal(guard(fixedPrompt), fixedPrompt);
	for (const path of [
		join(code, "link-to-secret"),
		join(code, "link-to-outside", "secret.txt"),
		join(code, "..", "beside.txt"),
		join(work, "beside.txt"),
		join(outside, "secret.txt"),
		`${code}-sibling/file`,
	]) {
		assert.throws(() => guard(path), /is outside the folders that the read tool may use in this run/, path);
	}
	assert.throws(
		() => guard(join(code, "link-to-secret")),
		(error) => error instanceof Error && error.message.endsWith(`It resolves to ${outside}/secret.txt.`),
	);
});

test(
	"the file tools read and write inside, and never through a link that points outside",
	ON_MACOS_OR_LINUX,
	async () => {
		const { code, outside, fixedPrompt } = folders();
		const read = readOperations(guardOf([code, fixedPrompt], "the read tool"));
		const write = writeOperations(guardOf([code], "the write tool"));
		const edit = editOperations(guardOf([code], "the edit tool"));
		assert.equal(String(await read.readFile(join(code, "src", "a.txt"))), "inside\n");
		assert.equal(String(await read.readFile(fixedPrompt)), "fixed prompt\n");
		await assert.rejects(read.readFile(join(code, "link-to-secret")), /is outside the folders/);
		await write.mkdir(join(code, "made", "deep"));
		await write.writeFile(join(code, "made", "deep", "b.txt"), "written\n");
		assert.equal(readFileSync(join(code, "made", "deep", "b.txt"), "utf8"), "written\n");
		await assert.rejects(write.writeFile(join(code, "link-to-outside", "new.txt"), "x"), /is outside the folders/);
		await assert.rejects(write.writeFile(join(code, "dangling"), "x"), /dangling has a symbolic link on its path/);
		await assert.rejects(write.writeFile(fixedPrompt, "x"), /is outside the folders that the write tool/);
		await assert.rejects(edit.readFile(fixedPrompt), /is outside the folders that the edit tool/);
		await edit.writeFile(join(code, "src", "a.txt"), "edited\n");
		assert.equal(readFileSync(join(code, "src", "a.txt"), "utf8"), "edited\n");
		assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "decoy secret\n");
	},
);

test(
	"a link that appears on the path after the check stops the open, so a swap cannot reach outside",
	ON_MACOS_OR_LINUX,
	async () => {
		const { code, outside } = folders();
		const pathThatTheGuardChecked = join(code, "link-to-outside", "secret.txt");
		const guardThatCheckedBeforeTheSwap = () => pathThatTheGuardChecked;
		const refused = /has a symbolic link on its path, so this tool does not open it/;
		await assert.rejects(readOperations(guardThatCheckedBeforeTheSwap).readFile("any"), refused);
		await assert.rejects(writeOperations(guardThatCheckedBeforeTheSwap).writeFile("any", "forged"), refused);
		await assert.rejects(readOperations(() => join(code, "link-to-secret")).readFile("any"), refused);
		assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "decoy secret\n");
	},
);

test("the write and edit tools refuse the .git folder of the checkout, so the tools of the engine cannot set a hook or a configuration that the host then runs", async () => {
	const { code } = folders();
	mkdirSync(join(code, ".git", "hooks"), { recursive: true });
	const guard = guardOf([code], "the write and edit tools", [join(code, ".git")]);
	for (const path of [join(code, ".git", "config"), join(code, ".git", "hooks", "pre-push"), join(code, ".git")]) {
		assert.throws(() => guard(path), /\.git, which the write and edit tools may not change in this run/, path);
	}
	assert.equal(guard(join(code, ".gitignore")), join(code, ".gitignore"));
	assert.equal(guard(join(code, "src", ".git-notes")), join(code, "src", ".git-notes"));
	await assert.rejects(writeOperations(guard).writeFile(join(code, ".git", "commondir"), "/tmp\n"), /may not change/);
});

test("the read tool asks for the image type of a file only after the guard, with the real path", async () => {
	const { code, outside } = folders();
	const asked: string[] = [];
	const imageTypeOf = async (path: string) => {
		asked.push(path);
		return "image/png";
	};
	const read = readOperations(guardOf([code], "the read tool"), imageTypeOf);
	assert.equal(await read.detectImageMimeType?.(join(code, "link-inside", "a.txt")), "image/png");
	await assert.rejects(read.detectImageMimeType?.(join(code, "link-to-secret")) ?? Promise.resolve(), /outside/);
	await assert.rejects(read.detectImageMimeType?.(join(outside, "secret.txt")) ?? Promise.resolve(), /outside/);
	assert.deepEqual(asked, [join(code, "src", "a.txt")]);
	assert.equal(readOperations(guardOf([code], "the read tool")).detectImageMimeType, undefined);
});
