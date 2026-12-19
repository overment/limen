import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PROFILE_TEMPLATE, sandboxProfile } from "../extension/sandbox.ts";

const folders = {
	work: "/runs/r/work",
	code: "/runs/r/work/code",
	writable: ["/runs/r/work/code", "/runs/r/work/home", "/runs/r/work/tmp"],
	writableOfTheMachine: [],
	shared: [],
	readOnly: ["/opt/node"],
	hidden: ["/home/a/.config/limen", "/runs"],
	above: ["/runs", "/runs/r"],
	record: "/runs/r/record",
	localSockets: [],
};
const ALLOW_WITH_NO_FILTER = /^\(allow [a-z*-]+(?: [a-z*-]+)*\)$/;

test("the profile names the folders of the run: read in the work folder and the read-only folders, write in the three writable ones, nothing in the record", () => {
	const profile = sandboxProfile(folders, []);
	const lines = profile.split("\n");
	assert.ok(lines.includes('(allow file-read-data (subpath "/opt/node"))'));
	assert.ok(lines.includes('(allow file-read-data (subpath "/runs/r/work"))'));
	assert.ok(
		lines.includes(
			'(allow file-write* (subpath "/runs/r/work/code") (subpath "/runs/r/work/home") (subpath "/runs/r/work/tmp"))',
		),
	);
	assert.ok(lines.includes('(deny file-read-data file-read-metadata file-write* (subpath "/runs/r/record"))'));
	const hiddenDeny = lines.indexOf('(deny file-read-data (subpath "/home/a/.config/limen") (subpath "/runs"))');
	assert.ok(
		hiddenDeny > lines.indexOf('(allow file-read-data (subpath "/opt/node"))'),
		"it wins over a read-only folder",
	);
	assert.ok(
		hiddenDeny < lines.indexOf('(allow file-read-data (subpath "/runs/r/work"))'),
		"the work folder stays readable",
	);
	const recordDeny = lines.indexOf('(deny file-read-data file-read-metadata file-write* (subpath "/runs/r/record"))');
	const lastAllowOfFiles = lines.findLastIndex((line) => /^\(allow file-/.test(line));
	assert.ok(recordDeny > lastAllowOfFiles, "the deny of the record comes after every allow of files, so it wins");
	assert.doesNotMatch(profile, /@[A-Z_]+@/);
});

test("each folder above the work folder is readable as that one exact folder, after the deny of the hidden folders", () => {
	const lines = sandboxProfile(folders, []).split("\n");
	const above = lines.indexOf('(allow file-read-data (literal "/runs") (literal "/runs/r"))');
	assert.ok(above > lines.indexOf('(deny file-read-data (subpath "/home/a/.config/limen") (subpath "/runs"))'));
	const recordDeny = lines.indexOf('(deny file-read-data file-read-metadata file-write* (subpath "/runs/r/record"))');
	assert.ok(above < recordDeny, "the record stays closed");
	const withNone = sandboxProfile({ ...folders, above: [] }, []);
	assert.doesNotMatch(withNone, /literal "\/runs"/);
});

test("a rule whose list of folders is empty is left out, because a rule with no filter would allow every path", () => {
	const profile = sandboxProfile({ ...folders, readOnly: [] }, []);
	const allowsEverything = profile.split("\n").filter((line) => ALLOW_WITH_NO_FILTER.test(line));
	assert.deepEqual(allowsEverything, ["(allow default)"]);
	assert.doesNotMatch(profile, /\(allow file-read-data \)/);
});

test("the template allows nothing with no filter except the default, and it has a deny of every write and read first", () => {
	const template = readFileSync(PROFILE_TEMPLATE, "utf8").split("\n");
	assert.deepEqual(
		template.filter((line) => ALLOW_WITH_NO_FILTER.test(line)),
		["(allow default)"],
	);
	assert.ok(template.indexOf('(deny file-write* (subpath "/"))') < template.findIndex((l) => l.includes("@WRITABLE@")));
	assert.ok(template.indexOf('(deny file-read-data (subpath "/"))') < template.findIndex((l) => l.includes("@WORK@")));
	assert.ok(template.includes("(deny mach-lookup)"));
	assert.ok(!template.some((line) => line.includes("cfprefsd")), "cfprefsd reads the preferences of the owner");
	const denyOfAWildcardRead = template.filter((line) => line.startsWith("(deny") && line.includes("file-read*"));
	assert.deepEqual(denyOfAWildcardRead, [], "a deny of file-read* loses to an allow of file-read-data, in any order");
});

test("a folder that is relative or holds a quote stops the profile", () => {
	assert.throws(() => sandboxProfile({ ...folders, readOnly: ["opt/node"] }, []), /must be absolute, with no quote/);
	assert.throws(() => sandboxProfile({ ...folders, readOnly: ['/opt/a"b'] }, []), /must be absolute, with no quote/);
	assert.throws(() => sandboxProfile({ ...folders, record: "/a\\b" }, []), /must be absolute, with no quote/);
});

const LOOKUPS_OF_EVERY_RUN =
	'(allow mach-lookup (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.diagnosticd") (global-name "com.apple.logd") (global-name "com.apple.logd.events") (global-name "com.apple.system.logger") (global-name "com.apple.system.DirectoryService.libinfo_v1") (global-name "com.apple.system.notification_center") (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.dnssd.service") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.SystemConfiguration.DNSConfiguration"))';
const rulesOfMachLookup = (profile: string) => profile.split("\n").filter((line) => line.includes("mach-lookup"));

test("with no Mach service of the machine the profile is the template without the line of the machine's services", () => {
	const profile = sandboxProfile(folders, []);
	assert.deepEqual(rulesOfMachLookup(profile), ["(deny mach-lookup)", LOOKUPS_OF_EVERY_RUN]);
	const template = readFileSync(PROFILE_TEMPLATE, "utf8").split("\n");
	const withoutTheLine = template.filter((line) => !line.includes("@MACH_SERVICES@")).join("\n");
	assert.equal(sandboxProfile(folders, [], withoutTheLine), profile);
});

test("each Mach service of the machine is allowed as a global name and as an XPC service name, and an entry with .* as each name with its prefix, after the deny", () => {
	const profile = sandboxProfile(folders, [
		"com.apple.cfprefsd.daemon",
		"org.chromium.Chromium.MachPortRendezvousServer.*",
	]);
	assert.deepEqual(rulesOfMachLookup(profile), [
		"(deny mach-lookup)",
		LOOKUPS_OF_EVERY_RUN,
		'(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (xpc-service-name "com.apple.cfprefsd.daemon") (global-name-regex #"^org\\.chromium\\.Chromium\\.MachPortRendezvousServer\\.") (xpc-service-name-regex #"^org\\.chromium\\.Chromium\\.MachPortRendezvousServer\\."))',
	]);
});

test("a Mach service that is not a name, or a name and .*, stops the profile", () => {
	for (const entry of ['a"b', "a b", "com.apple.*.x", "*", "com.apple.x*", "a\nb", ""]) {
		assert.throws(() => sandboxProfile(folders, [entry]), /The sandbox cannot name the Mach service/, entry);
	}
});

const rulesOfTheNetwork = (profile: string) => profile.split("\n").filter((line) => line.includes("network-outbound"));

test("with no Unix socket of the machine the profile is the template without the line of the machine's sockets", () => {
	const profile = sandboxProfile(folders, []);
	const template = readFileSync(PROFILE_TEMPLATE, "utf8").split("\n");
	const withoutTheLine = template.filter((line) => !line.includes("@LOCAL_SOCKETS@")).join("\n");
	assert.equal(sandboxProfile(folders, [], withoutTheLine), profile);
	assert.equal(rulesOfTheNetwork(profile).length, 3);
});

test("each Unix socket of the machine is allowed as that one exact path, after the deny of every socket", () => {
	const sockets = ["/home/a/Library/Some Helper/helper.sock", "/private/var/run/other.sock"];
	const profile = sandboxProfile({ ...folders, localSockets: sockets }, []);
	assert.deepEqual(rulesOfTheNetwork(profile), [
		'(deny network-outbound (subpath "/"))',
		'(allow network-outbound (literal "/private/var/run/mDNSResponder") (literal "/private/var/run/syslog"))',
		'(allow network-outbound (subpath "/runs/r/work/code") (subpath "/runs/r/work/home") (subpath "/runs/r/work/tmp"))',
		'(allow network-outbound (literal "/home/a/Library/Some Helper/helper.sock") (literal "/private/var/run/other.sock"))',
	]);
	for (const socket of ["helper.sock", '/tmp/a"b.sock', "/tmp/a\\b.sock"]) {
		assert.throws(() => sandboxProfile({ ...folders, localSockets: [socket] }, []), /must be absolute/, socket);
	}
});

const rulesThatName = (profile: string, folder: string) => profile.split("\n").filter((line) => line.includes(folder));

test("with no shared folder the profile is the template without the two lines of the shared folder", () => {
	const profile = sandboxProfile(folders, []);
	const template = readFileSync(PROFILE_TEMPLATE, "utf8").split("\n");
	const withoutTheLines = template.filter((line) => !line.includes("@SHARED@"));
	assert.equal(template.length - withoutTheLines.length, 2);
	assert.equal(sandboxProfile(folders, [], withoutTheLines.join("\n")), profile);
});

test("the shared folder of the machine is read and written, also inside a hidden runs folder, and the record stays closed", () => {
	const lines = sandboxProfile({ ...folders, shared: ["/runs/.shared"] }, []).split("\n");
	assert.deepEqual(rulesThatName(lines.join("\n"), "/runs/.shared"), [
		'(allow file-read-data (subpath "/runs/.shared"))',
		'(allow file-write* (subpath "/runs/.shared"))',
	]);
	const read = lines.indexOf('(allow file-read-data (subpath "/runs/.shared"))');
	const write = lines.indexOf('(allow file-write* (subpath "/runs/.shared"))');
	assert.ok(read > lines.indexOf('(deny file-read-data (subpath "/home/a/.config/limen") (subpath "/runs"))'));
	assert.ok(write > lines.indexOf('(deny file-write* (subpath "/"))'));
	const recordDeny = lines.indexOf('(deny file-read-data file-read-metadata file-write* (subpath "/runs/r/record"))');
	assert.ok(recordDeny > Math.max(read, write), "the deny of the record still comes last");
});

test("with no writable folder of the machine the profile is the template without the two lines of those folders, and it allows no write that it did not allow before", () => {
	const profile = sandboxProfile(folders, []);
	const template = readFileSync(PROFILE_TEMPLATE, "utf8").split("\n");
	const withoutTheLines = template.filter((line) => !line.includes("@WRITABLE_OF_THE_MACHINE@"));
	assert.equal(template.length - withoutTheLines.length, 2);
	assert.equal(sandboxProfile(folders, [], withoutTheLines.join("\n")), profile);
	const allowsOfAWrite = profile.split("\n").filter((line) => line.startsWith("(allow file-write*"));
	assert.equal(allowsOfAWrite.length, 3, "the devices, the folders of the run, and the files of Git");
});

test("a writable folder of the machine is read and written, a hidden folder wins over it for both, the folders of the run stay writable after that deny, and the record stays closed", () => {
	const listed = ["/private/var/folders/x/T/Some Lab", "/Volumes/Bench"];
	const lines = sandboxProfile({ ...folders, writableOfTheMachine: listed }, []).split("\n");
	const both = '(subpath "/private/var/folders/x/T/Some Lab") (subpath "/Volumes/Bench")';
	assert.deepEqual(rulesThatName(lines.join("\n"), "Some Lab"), [
		`(allow file-read-data ${both})`,
		`(allow file-write* ${both})`,
	]);
	const hidden = '(subpath "/home/a/.config/limen") (subpath "/runs")';
	const read = lines.indexOf(`(allow file-read-data ${both})`);
	const write = lines.indexOf(`(allow file-write* ${both})`);
	const hiddenFromARead = lines.indexOf(`(deny file-read-data ${hidden})`);
	const hiddenFromAWrite = lines.indexOf(`(deny file-write* ${hidden})`);
	assert.ok(Math.min(read, write, hiddenFromARead, hiddenFromAWrite) >= 0, "the profile holds each of the four rules");
	assert.ok(read < hiddenFromARead, "a hidden folder inside a writable folder of the machine is not read");
	assert.ok(write > lines.indexOf('(deny file-write* (subpath "/"))'));
	assert.ok(write < hiddenFromAWrite, "a hidden folder inside a writable folder of the machine is not written");
	const ofTheRun = lines.findIndex((line) => line.startsWith('(allow file-write* (subpath "/runs/r/work/code")'));
	assert.ok(
		ofTheRun > hiddenFromAWrite,
		"the checkout, the home and the temp folder of the run are in the runs folder",
	);
	const recordDeny = lines.indexOf('(deny file-read-data file-read-metadata file-write* (subpath "/runs/r/record"))');
	assert.ok(recordDeny > Math.max(read, write), "the deny of the record still comes last");
	const tokenOfCargo = lines.findIndex((line) => line.startsWith("(deny file-read-data (regex") && /cargo/.test(line));
	assert.ok(tokenOfCargo > read, "a token of cargo in a writable folder of the machine is not read");
	assert.deepEqual(
		rulesOfTheNetwork(lines.join("\n")).filter((line) => line.includes("Some Lab")),
		[],
		"a socket in a writable folder of the machine is a socket outside the run",
	);
	assert.throws(
		() => sandboxProfile({ ...folders, writableOfTheMachine: ['/tmp/a"b'] }, []),
		/must be absolute, with no quote/,
	);
});
