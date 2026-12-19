import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sandboxPlanOf } from "../extension/sandbox-plan.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

test("a Unix socket of the machine that exists is named by its real path, and one that does not exist yet as written", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const code = join(base, "run", "work", "code");
	const record = join(base, "run", "record");
	const helper = join(base, "helper");
	for (const folder of [code, record, helper]) {
		mkdirSync(folder, { recursive: true });
	}
	writeFileSync(join(helper, "helper.sock"), "");
	symlinkSync(helper, join(base, "link"));
	const notYet = join(base, "link", "later.sock");
	const plan = sandboxPlanOf({
		checkout: code,
		record,
		readOnly: [],
		machServices: [],
		localSockets: [join(base, "link", "helper.sock"), notYet],
		environment: {},
		ownerHome: join(base, "owner"),
	});
	assert.deepEqual(plan.folders.localSockets, [join(helper, "helper.sock"), notYet]);
});

function aRunIn(runs: string, name: string) {
	const code = join(runs, name, "work", "code");
	const record = join(runs, name, "record");
	for (const folder of [code, record]) {
		mkdirSync(folder, { recursive: true });
	}
	return { checkout: code, record, readOnly: [], machServices: [], localSockets: [], environment: {}, ownerHome: "/o" };
}

test("the plan of a run makes the shared folder of the machine and names it by its real path, and two runs get the same one", () => {
	const base = tempFolderOfATest("limen-plan-");
	symlinkSync(realpathSync(base), `${base}-link`);
	const shared = join(`${base}-link`, "runs", ".shared");
	const first = sandboxPlanOf({ ...aRunIn(join(base, "runs"), "r1"), shared });
	const real = join(realpathSync(base), "runs", ".shared");
	assert.equal(existsSync(real), true);
	assert.equal(first.shared, real);
	assert.deepEqual(first.folders.shared, [real]);
	assert.ok(!first.folders.writable.includes(real), "the three folders of the run stay the writable ones of the run");
	writeFileSync(join(real, "kept.txt"), "of the first run\n");
	const second = sandboxPlanOf({ ...aRunIn(join(base, "runs"), "r2"), shared });
	assert.equal(second.shared, real);
	assert.equal(existsSync(join(real, "kept.txt")), true);
});

test("even without references the shared folder cannot redirect commands to another run's record", () => {
	const runs = realpathSync(tempFolderOfATest("limen-plan-"));
	const shared = join(runs, ".shared");
	const guest = { ...aRunIn(runs, "guest"), shared };
	const other = aRunIn(runs, "other");
	assert.equal(sandboxPlanOf(guest).shared, shared);
	rmdirSync(shared);
	for (const target of [runs, join(runs, "other"), other.record, join(runs, "not-yet")]) {
		symlinkSync(target, shared);
		assert.throws(() => sandboxPlanOf(guest), /shared folder.*symbolic link/);
		unlinkSync(shared);
	}
});

test("without grants the plan still protects the real runs folder after a link changes", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const data = join(base, "data");
	const runs = join(data, "runs");
	const lab = join(base, "lab");
	const target = join(lab, "runs");
	const guest = { ...aRunIn(target, "guest"), hidden: [data], shared: join(runs, ".shared") };
	const other = aRunIn(target, "other");
	mkdirSync(data);
	symlinkSync(target, runs);
	const plan = (folder: string) => sandboxPlanOf({ ...guest, writable: [folder] });
	for (const folder of [lab, target, other.record, join(target, "not-yet")]) {
		assert.throws(() => plan(folder), /writableFolders.*runs folder/);
	}
	assert.equal(existsSync(guest.shared), false);
	assert.equal(existsSync(join(target, "not-yet")), false);
	const beside = `${target}-lab`;
	const { folders } = plan(beside);
	assert.deepEqual(folders.writableOfTheMachine, [beside]);
	assert.ok(folders.hidden.includes(target));
	const redirect = join(beside, "redirect");
	symlinkSync(target, redirect);
	unlinkSync(runs);
	symlinkSync(redirect, runs);
	assert.throws(() => plan(beside), /runs folder.*leads through/);
});

test("the plan of a run with no shared folder names none and makes none", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const plan = sandboxPlanOf(aRunIn(join(base, "runs"), "r1"));
	assert.equal(plan.shared, undefined);
	assert.deepEqual(plan.folders.shared, []);
	assert.equal(existsSync(join(base, "runs", ".shared")), false);
});

test("the plan of a run makes each writable folder of the machine that does not exist, with each folder above it, names it as the configuration wrote it, and keeps what an existing one holds", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	mkdirSync(join(base, "kept"));
	writeFileSync(join(base, "kept", "file.txt"), "of the owner\n");
	const writable = [join(base, "not", "yet", "Some Lab"), `${join(base, "kept")}/`];
	const plan = sandboxPlanOf({ ...aRunIn(join(base, "runs"), "r1"), writable });
	assert.deepEqual(plan.folders.writableOfTheMachine, [join(base, "not", "yet", "Some Lab"), join(base, "kept")]);
	assert.equal(existsSync(join(base, "not", "yet", "Some Lab")), true);
	assert.equal(existsSync(join(base, "kept", "file.txt")), true);
	assert.equal(plan.folders.writable.length, 3, "the three folders of the run stay the writable ones of the run");
	assert.deepEqual(plan.folders.shared, []);
	assert.deepEqual(sandboxPlanOf(aRunIn(join(base, "runs"), "r2")).folders.writableOfTheMachine, []);
});

const WHY_NO_LINK =
	"A command of a run can put a link in the place of a folder that it writes, so a run opens a listed folder only by a path with no link.";
const refusalOfALink = (folder: string, found: string, fix: string) => ({
	message: `The writable folder ${folder} of this machine has a symbolic link on its path: ${found}. ${WHY_NO_LINK} ${fix}`,
});
const refusalOfALinkTo = (folder: string, real: string) =>
	refusalOfALink(
		folder,
		`its real path is ${real}`,
		`Remove the link, or write ${real} in the field "writableFolders".`,
	);
const refusalOfALinkToNothing = (folder: string, link: string) =>
	refusalOfALink(
		folder,
		`${link} is a symbolic link that leads to no folder`,
		`Remove the link ${link}, or name another folder in the field "writableFolders".`,
	);

test("a writable folder of the machine that a command replaced with a symbolic link stops the start of the next run, and the plan names nothing behind the link", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const [lab, ownerHome] = [join(base, "lab"), join(base, "owner-home")];
	mkdirSync(ownerHome);
	const run = { ...aRunIn(join(base, "runs"), "r1"), writable: [lab] };
	assert.deepEqual(sandboxPlanOf(run).folders.writableOfTheMachine, [lab]);
	rmdirSync(lab);
	symlinkSync(ownerHome, lab);
	assert.throws(() => sandboxPlanOf(run), refusalOfALinkTo(lab, ownerHome));
	unlinkSync(lab);
	symlinkSync(join(base, "nothing"), lab);
	assert.throws(() => sandboxPlanOf(run), refusalOfALinkToNothing(lab, lab));
	assert.equal(existsSync(join(base, "nothing")), false, "the plan makes nothing where a link leads");
	unlinkSync(lab);
	assert.deepEqual(sandboxPlanOf(run).folders.writableOfTheMachine, [lab], "with no link the run starts again");
});

test("a symbolic link in a folder above a writable folder of the machine stops the start of the run, the refusal names the real path, and the plan makes no folder behind the link", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const ownerHome = join(base, "owner-home");
	mkdirSync(ownerHome);
	symlinkSync(ownerHome, join(base, "link"));
	const listed = join(base, "link", "not", "yet");
	const run = { ...aRunIn(join(base, "runs"), "r1"), writable: [listed] };
	const refusal = refusalOfALinkTo(listed, join(ownerHome, "not", "yet"));
	assert.throws(() => sandboxPlanOf(run), refusal);
	assert.equal(existsSync(join(ownerHome, "not")), false);
	const byTheRealPath = { ...run, writable: [join(ownerHome, "not", "yet")] };
	assert.deepEqual(sandboxPlanOf(byTheRealPath).folders.writableOfTheMachine, [join(ownerHome, "not", "yet")]);
});

test("a writable folder of the machine inside a hidden folder of Limen stops the start of the run, also when the hidden folder is named through a link, and the plan makes no folder there", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const config = join(base, "config", "limen");
	mkdirSync(config, { recursive: true });
	symlinkSync(config, join(base, "link-to-the-config"));
	const start = (writable: string, hidden: string) =>
		sandboxPlanOf({ ...aRunIn(join(base, "runs"), "r1"), writable: [writable], hidden: [hidden] });
	const refusal = (folder: string, hidden = config) => ({
		message: `The writable folder ${folder} of this machine is inside ${hidden}, a folder of Limen that a command of a run cannot open. Remove ${folder} from the field "writableFolders".`,
	});
	assert.throws(() => start(join(config, "keys"), config), refusal(join(config, "keys")));
	assert.throws(() => start(join(config, "keys"), join(base, "link-to-the-config")), refusal(join(config, "keys")));
	assert.throws(() => start(config, config), refusal(config));
	assert.equal(existsSync(join(config, "keys")), false);
	const notMadeYet = join(base, "data", "limen");
	assert.throws(() => start(join(notMadeYet, "lab"), notMadeYet), refusal(join(notMadeYet, "lab"), notMadeYet));
	assert.equal(existsSync(notMadeYet), false);
	const besideIt = start(join(base, "config", "limen-lab"), config);
	assert.deepEqual(besideIt.folders.writableOfTheMachine, [join(base, "config", "limen-lab")]);
	assert.deepEqual(besideIt.folders.hidden, [config]);
});

test("a writable folder of the machine that holds a hidden folder of Limen, directly or some levels below, stops the start of the run, also when the hidden folder is named through a link or is not made yet, and the plan makes no folder", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const data = join(base, "local", "share", "limen");
	mkdirSync(data, { recursive: true });
	symlinkSync(data, join(base, "link-to-the-data"));
	const start = (writable: string, hidden: string) =>
		sandboxPlanOf({ ...aRunIn(join(base, "runs"), "r1"), writable: [writable], hidden: [hidden] });
	const refusal = (folder: string, hidden = data) => ({
		message: `The writable folder ${folder} of this machine holds ${hidden}, a folder of Limen that a command of a run cannot open. A command that writes the outer folder could move a folder between them, and open the folder of Limen under the new name. Remove ${folder} from the field "writableFolders".`,
	});
	assert.throws(() => start(join(base, "local", "share"), data), refusal(join(base, "local", "share")));
	assert.throws(() => start(join(base, "local"), data), refusal(join(base, "local")));
	assert.throws(() => start(join(base, "local"), join(base, "link-to-the-data")), refusal(join(base, "local")));
	const notMadeYet = join(base, "not", "made", "yet", "limen");
	assert.throws(() => start(join(base, "not", "made"), notMadeYet), refusal(join(base, "not", "made"), notMadeYet));
	assert.equal(existsSync(join(base, "not")), false);
});

const refusalOfAPathThroughAWritableFolder = (path: string, source: string, folder: string) => ({
	message: `The path ${path}, which ${source} names, leads through ${folder}, a writable folder of this machine. A command of a run writes that folder, so it can put a symbolic link on the path, and the next run would open what the link leads to. Name a path outside ${folder} in ${source}, or remove ${folder} from the field "writableFolders".`,
});

test("a read-only folder or a Unix socket in a writable folder of the machine stops the start of the run, also after a command put a symbolic link in its place, and the plan makes no folder", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const [data, ssh] = [join(base, "data"), join(base, "owner-home", ".ssh")];
	const [tools, socket] = [join(data, "tools"), join(data, "pg.sock")];
	for (const folder of [tools, ssh]) {
		mkdirSync(folder, { recursive: true });
	}
	writeFileSync(socket, "");
	writeFileSync(join(base, "owner-home", "agent.sock"), "");
	const run = { ...aRunIn(join(base, "runs"), "r1"), writable: [data, join(base, "not", "yet")] };
	const ofReadOnly = refusalOfAPathThroughAWritableFolder(tools, 'the field "readOnlyFolders"', data);
	const ofSockets = refusalOfAPathThroughAWritableFolder(socket, 'the field "localSockets"', data);
	assert.throws(() => sandboxPlanOf({ ...run, readOnly: [tools] }), ofReadOnly);
	assert.throws(() => sandboxPlanOf({ ...run, localSockets: [socket] }), ofSockets);
	renameSync(tools, join(data, "moved"));
	symlinkSync(ssh, tools);
	rmSync(socket);
	symlinkSync(join(base, "owner-home", "agent.sock"), socket);
	assert.throws(() => sandboxPlanOf({ ...run, readOnly: [tools] }), ofReadOnly);
	assert.throws(() => sandboxPlanOf({ ...run, localSockets: [socket] }), ofSockets);
	const inAFolderThatIsNotMadeYet = join(base, "not", "yet", "tools");
	assert.throws(
		() => sandboxPlanOf({ ...run, readOnly: [inAFolderThatIsNotMadeYet] }),
		refusalOfAPathThroughAWritableFolder(
			inAFolderThatIsNotMadeYet,
			'the field "readOnlyFolders"',
			join(base, "not", "yet"),
		),
	);
	assert.equal(existsSync(join(base, "not")), false);
	const outside = sandboxPlanOf({
		...run,
		readOnly: [ssh, base],
		localSockets: [join(base, "owner-home", "agent.sock")],
	});
	assert.deepEqual(outside.folders.readOnly.slice(0, 2), [ssh, base]);
	assert.deepEqual(outside.folders.localSockets, [join(base, "owner-home", "agent.sock")]);
});

test("a path that reaches a writable folder of the machine only through a symbolic link stops the start of the run: a read-only folder, a Unix socket and the developer folder of DEVELOPER_DIR", () => {
	const base = realpathSync(tempFolderOfATest("limen-plan-"));
	const data = join(base, "data");
	mkdirSync(join(data, "tools", "deep"), { recursive: true });
	mkdirSync(join(base, "outside", "tools"), { recursive: true });
	symlinkSync(data, join(base, "link-to-the-data"));
	symlinkSync(join("..", "data", "tools"), join(base, "outside", "relative-link"));
	symlinkSync(join(base, "outside", "loop"), join(base, "outside", "loop"));
	const run = { ...aRunIn(join(base, "runs"), "r1"), writable: [data] };
	const start = (more: object) => sandboxPlanOf({ ...run, ...more });
	for (const path of [
		join(base, "link-to-the-data", "tools"),
		join(base, "outside", "relative-link", "deep"),
		`${base}/outside/tools/../../data/tools`,
		`${base}/link-to-the-data/../outside/tools`,
	]) {
		const refusal = (source: string) => refusalOfAPathThroughAWritableFolder(path, source, data);
		assert.throws(() => start({ readOnly: [path] }), refusal('the field "readOnlyFolders"'));
		assert.throws(() => start({ localSockets: [path] }), refusal('the field "localSockets"'));
		assert.throws(() => start({ environment: { DEVELOPER_DIR: path } }), refusal("the variable DEVELOPER_DIR"));
	}
	const outside = [
		join(base, "outside", "tools"),
		join(base, "outside", "loop"),
		join(base, "outside", "tools", "file", "x"),
	];
	writeFileSync(join(base, "outside", "tools", "file"), "");
	const plan = start({ readOnly: outside, localSockets: outside, environment: { DEVELOPER_DIR: outside[0] } });
	assert.deepEqual(plan.folders.localSockets, outside);
	const withNoWritableFolder = sandboxPlanOf({ ...aRunIn(join(base, "runs"), "r2"), readOnly: [join(data, "tools")] });
	assert.deepEqual(withNoWritableFolder.folders.readOnly.slice(0, 1), [join(data, "tools")]);
});
