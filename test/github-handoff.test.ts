import assert from "node:assert/strict";
import { test } from "node:test";
import { readHandoff } from "../github/handoff.ts";
import { endsWithAQuestionToTheOwner } from "../github/publication.ts";
import { withoutSecrets } from "../github/without-secrets.ts";

const builder = { role: "builder", outcome: "ready", summary: "It works.\n\n- `npm test` → pass" };

test("the result of a run reads as the handoff of its role: the role, the outcome or the verdict, and the summary", () => {
	assert.deepEqual(readHandoff(JSON.stringify(builder)), builder);
	const review = { role: "reviewer", outcome: "ready", verdict: "approve", summary: "No defect blocks." };
	assert.deepEqual(readHandoff(JSON.stringify(review)), {
		role: "reviewer",
		verdict: "approve",
		summary: "No defect blocks.",
	});
	assert.deepEqual(readHandoff(JSON.stringify({ ...builder, review: true, notes: "n" })), builder);
});

test("a result with an unknown role or an outcome outside the list is not a handoff", () => {
	const read = (fields: object) => () => readHandoff(JSON.stringify(fields));
	assert.throws(read({ ...builder, role: "coordinator" }), /not a handoff: the role is "coordinator"/);
	assert.throws(
		read({ ...builder, outcome: "merged" }),
		/not a handoff: the outcome "merged" is not one of ready, ready-fast, continue, blocked, nothing-to-do/,
	);
	assert.throws(
		read({ role: "reviewer", outcome: "ready", verdict: "lgtm", summary: "s" }),
		/the verdict "lgtm" is not one of approve, request-changes/,
	);
	assert.throws(read({ role: "reviewer", outcome: "ready", summary: "s" }), /the verdict "" is not one of/);
	assert.throws(() => readHandoff("[1]"), /The result of the run is not an object/);
	assert.throws(() => readHandoff("{half"), SyntaxError);
});

test("a handoff can name the issues that a blocked builder waits for: never its own issue, never with another outcome, and a list that is wrong names none", () => {
	const blocked = { role: "builder", outcome: "blocked", summary: "The parser must land first." };
	const read = (fields: object) => readHandoff(JSON.stringify({ ...blocked, ...fields }), [], 8);
	const waits = read({ prerequisites: [5, 8, 5] });
	assert.deepEqual(waits, { ...blocked, prerequisites: [5] });
	assert.equal(endsWithAQuestionToTheOwner(waits), false);
	for (const fields of [{ prerequisites: [8] }, { prerequisites: [-1] }, { prerequisites: "#5" }, {}]) {
		assert.deepEqual(read(fields), blocked);
		assert.equal(endsWithAQuestionToTheOwner(read(fields)), true);
	}
	assert.deepEqual(read({ outcome: "ready", prerequisites: [5] }), { ...blocked, outcome: "ready" });
});

test("a handoff with no summary, as an end of an earlier version of Limen holds it, reads with an empty summary", () => {
	const earlier = { role: "builder", outcome: "ready", result: "r", why: "w", check: "Nothing.", proof: "p" };
	assert.deepEqual(readHandoff(JSON.stringify(earlier)), { role: "builder", outcome: "ready", summary: "" });
	assert.equal(readHandoff(JSON.stringify({ ...builder, summary: 7 })).summary, "");
});

const sha = "0123456789abcdef0123456789abcdef01234567";
const digest = "0123456789abcdef".repeat(4);

test("lowercase Git IDs and SHA-256 digests survive as words and in GitHub links", () => {
	for (const id of [sha, digest]) {
		const repo = "https://github.com/octo/alpha";
		const links = `[commit](${repo}/commit/${id}) [file](${repo}/blob/${id}/src/main.ts#L42)`;
		assert.equal(withoutSecrets(id), id);
		assert.equal(withoutSecrets(links), links);
	}
});

test("Rust paths and equality checks after secret names stay readable", () => {
	for (const code of [
		"token::parse_identifier",
		"secret::KeyMaterial",
		"token == expected_value",
		"password === expected_hash",
		"token==expected_value",
		"password===expected_hash",
	]) {
		assert.equal(withoutSecrets(code), code);
	}
});

test("the word token introduces a login value but not an equality operator", () => {
	assert.equal(withoutSecrets("token ==expected_value"), "token ==expected_value");
	assert.equal(withoutSecrets("token ===expected_hash"), "token ===expected_hash");
	assert.equal(withoutSecrets("token abcdefghijklmnop"), "token [removed]");
});

test("a single colon or equals sign after a secret name still hides the value", () => {
	for (const value of ["abcd1234efgh", "supersecret"]) {
		assert.equal(withoutSecrets(`token=${value}`), "token=[removed]");
		assert.equal(withoutSecrets(`api_key: "${value}"`), 'api_key: "[removed]"');
		assert.equal(withoutSecrets(`password=${value}`), "password=[removed]");
	}
});

test("hash-shaped secrets still match machine values, login and secret fields, URL passwords and private keys", () => {
	for (const id of [sha, digest]) {
		assert.equal(withoutSecrets(id, [id]), "[removed]");
		assert.equal(withoutSecrets(`Bearer ${id}`), "Bearer [removed]");
		assert.equal(withoutSecrets(`token=${id}`), "token=[removed]");
		assert.equal(withoutSecrets(`https://user:${id}@example.com`), "https://user:[removed]@example.com");
		assert.equal(withoutSecrets(`-----BEGIN PRIVATE KEY-----\n${id}\n-----END PRIVATE KEY-----`), "[removed]");
	}
});

test("other long mixed words are removed in full, even with a hash prefix", () => {
	for (const word of [
		`${sha}0`,
		digest.slice(1),
		`${digest}a`,
		sha.toUpperCase(),
		`ghp_${sha}`,
		`${sha}_extra`,
		`${sha}-extra`,
		`${sha}+123`,
		`${digest}=`,
		"c3ludGhldGljIGtleSBmb3IgdGhlIHJlZGFjdGlvbiB0ZXN0cw==",
	]) {
		assert.equal(withoutSecrets(word), "[removed]");
	}
});

test("the read of a handoff removes each secret from its summary: a token by its form, and a secret that this machine knows", () => {
	const summary = "Use sk-0123456789abcdefghij or the word plain-secret-of-the-machine.";
	const read = readHandoff(JSON.stringify({ ...builder, summary }), ["plain-secret-of-the-machine"]);
	assert.equal(read.summary, "Use [removed] or the word [removed].");
});
