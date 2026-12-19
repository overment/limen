import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_ROLES, appManifest } from "../apps/manifest.ts";

const ALLOWED = {
	builder: {
		contents: "write",
		issues: "write",
		pull_requests: "write",
		metadata: "read",
		checks: "read",
		statuses: "read",
	},
	reviewer: {
		contents: "write",
		issues: "read",
		pull_requests: "write",
		metadata: "read",
		checks: "read",
		statuses: "read",
	},
};
const NEVER_GRANTED = ["workflows", "administration", "secrets", "actions"];

test("each manifest holds only the allowed permissions, at the allowed level", () => {
	for (const role of APP_ROLES) {
		const permissions: Record<string, string> = {
			...appManifest(role, { owner: "octo", port: 1 }).default_permissions,
		};
		assert.deepEqual(permissions, ALLOWED[role], `${role} has exactly the allowed permissions`);
		for (const name of NEVER_GRANTED) {
			assert.equal(name in permissions, false, `${role} has no ${name} permission`);
		}
	}
});

test("each App is named for its role and its owner, is not public, and has no active webhook", () => {
	const builder = appManifest("builder", { owner: "octo", port: 4567 });
	const reviewer = appManifest("reviewer", { owner: "octo", port: 4567 });
	assert.equal(builder.name, "limen-builder-octo");
	assert.equal(reviewer.name, "limen-reviewer-octo");
	for (const manifest of [builder, reviewer]) {
		assert.equal(manifest.public, false);
		assert.equal(manifest.hook_attributes.active, false);
		assert.deepEqual(manifest.default_events, []);
		assert.equal(manifest.redirect_url, "http://127.0.0.1:4567/callback");
	}
});

test("the homepage and the webhook URL are the owner on GitHub, also on another host", () => {
	assert.equal(appManifest("builder", { owner: "octo", port: 1 }).url, "https://github.com/octo");
	assert.equal(
		appManifest("builder", { owner: "octo", port: 1, github: "http://127.0.0.1:9" }).url,
		"http://127.0.0.1:9/octo",
	);
	const elsewhere = appManifest("reviewer", { owner: "octo", port: 1, github: "http://127.0.0.1:9" });
	assert.equal(elsewhere.hook_attributes.url, "http://127.0.0.1:9/octo");
});
