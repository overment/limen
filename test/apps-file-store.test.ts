import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileStore } from "../apps/file-store.ts";
import { errorOf, testKey } from "./apps-fakes.ts";

const UID = process.getuid?.() ?? 0;
const NAME = "limen-builder-octo";

function aConfigFolder() {
	const config = mkdtempSync(join(tmpdir(), "limen-keys-"));
	const folder = join(config, "keys");
	return { config, folder, store: fileStore({ folder, uid: UID }) };
}

function assertQuotesNoKey(message: string, key: string) {
	const lines = key.split("\n").filter((line) => line.length > 20);
	assert.ok(!lines.some((line) => message.includes(line)), "the message quotes a line of the key");
	assert.doesNotMatch(message, /PRIVATE KEY/);
}

const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);

test("a folder of plain files that a person puts in place is the store: a key that no command of Limen wrote is read", () => {
	const { folder, store } = aConfigFolder();
	const { privateKeyPem } = testKey();
	mkdirSync(folder, { mode: 0o700 });
	writeFileSync(join(folder, `${NAME}.key`), privateKeyPem, { mode: 0o600 });
	assert.equal(store.get(NAME), privateKeyPem);
});

test("the file store keeps a key in one file of mode 600 in a folder of mode 700 that it makes, and gives it back whole", () => {
	const { folder, store } = aConfigFolder();
	for (const key of [testKey(), testKey(4096)]) {
		store.put(NAME, key.privateKeyPem);
		assert.equal(store.get(NAME), key.privateKeyPem);
	}
	assert.deepEqual([modeOf(folder), modeOf(join(folder, `${NAME}.key`))], ["700", "600"]);
	assert.deepEqual(readdirSync(folder), [`${NAME}.key`], "no temp file stays");
	store.put("Limen builder / octo", "second");
	assert.equal(store.get("Limen builder / octo"), "second");
	assert.ok(readdirSync(folder).includes("Limen%20builder%20%2F%20octo.key"));
	assert.match(store.name, /^the key folder .+keys$/);
});

test("a key folder or a key file that the group or others can read, a link, another owner or a missing key is refused, and no message quotes a key", () => {
	const { config, folder, store } = aConfigFolder();
	const { privateKeyPem } = testKey();
	store.put(NAME, privateKeyPem);
	const file = join(folder, `${NAME}.key`);
	chmodSync(file, 0o640);
	const readable = errorOf(() => store.get(NAME));
	assert.match(readable, /has the mode 640, so the group or others can reach it; Limen needs 600: chmod 600 /);
	assert.match(
		errorOf(() => store.put(NAME, privateKeyPem)),
		/was not stored: .+ has the mode 640/,
	);
	chmodSync(file, 0o600);
	chmodSync(folder, 0o750);
	assert.match(
		errorOf(() => store.get(NAME)),
		/The key folder is refused: .+ has the mode 750.+chmod 700/,
	);
	chmodSync(folder, 0o700);
	const elsewhere = join(config, "elsewhere.pem");
	writeFileSync(elsewhere, privateKeyPem, { mode: 0o600 });
	symlinkSync(elsewhere, join(folder, "linked.key"));
	assert.match(
		errorOf(() => store.get("linked")),
		/is a link, and Limen keeps a key only in a real file/,
	);
	const linkedFolder = join(config, "linked-keys");
	symlinkSync(folder, linkedFolder);
	const throughALink = fileStore({ folder: linkedFolder, uid: UID });
	assert.match(
		errorOf(() => throughALink.get(NAME)),
		/is a link, and Limen keeps a key only in a real folder/,
	);
	assert.match(
		errorOf(() => throughALink.put(NAME, privateKeyPem)),
		/is a link/,
	);
	const another = fileStore({ folder, uid: UID + 1 });
	assert.match(
		errorOf(() => another.get(NAME)),
		/belongs to the user \d+, not to this user/,
	);
	assert.match(
		errorOf(() => store.get("limen-reviewer-octo")),
		/holds no key limen-reviewer-octo: put the private key of the App \(the \.pem file of GitHub\) in .+keys\/limen-reviewer-octo\.key, mode 600, in a folder of mode 700\.$/,
	);
	const none = fileStore({ folder: join(config, "none"), uid: UID });
	assert.match(
		errorOf(() => none.get(NAME)),
		/none holds no key limen-builder-octo: put/,
	);
	for (const message of [readable, errorOf(() => another.get(NAME)), errorOf(() => store.get("linked"))]) {
		assertQuotesNoKey(message, privateKeyPem);
	}
});

test("a folder that exists with a wide mode is not made narrower by a put: it is refused, and nothing is written", () => {
	const { folder, store } = aConfigFolder();
	mkdirSync(folder, { mode: 0o755 });
	chmodSync(folder, 0o755);
	assert.match(
		errorOf(() => store.put(NAME, "secret")),
		/has the mode 755/,
	);
	assert.deepEqual(readdirSync(folder), []);
});
