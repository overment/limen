import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SandboxSettings } from "../extension/sandbox-settings.ts";
import { reserveWebCall, webGrant } from "../extension/web-grant.ts";
import { webResearchTools } from "../extension/web-research.ts";
import { webResearchCheck } from "../machine/check-machine.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const path = (name: string) => `/nix/store/${"1".repeat(32)}-${name}/bin/${name}`;
const approval = `all-sandboxed-repositories\n${path("brave-search")}\n${path("firecrawl-local")}\n`;

function fixture() {
	const data = realpathSync(tempFolderOfATest("limen-web-"));
	const folder = join(data, "web-research");
	mkdirSync(folder, { mode: 0o700 });
	const file = join(folder, "approval");
	writeFileSync(file, approval, { mode: 0o600 });
	const sandbox: SandboxSettings = {
		name: "sandbox-exec",
		readOnly: [],
		hidden: [join(data, "config"), data],
		writable: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
	};
	const calls: string[][] = [];
	const machine = {
		trustedClient: () => true,
		reserveWebCall: () => true,
		invoke: async (program: string, args: string[], _signal: AbortSignal) => {
			calls.push([program, ...args]);
			return "external result";
		},
	};
	const options = { sandbox, attended: false };
	const tools = webResearchTools(options, machine);
	const call = async (index: number, input: Record<string, unknown>, signal?: AbortSignal) => {
		const tool = tools[index];
		assert.ok(tool);
		const result = await tool.execute("id", input, signal, undefined, {});
		return result.content[0]?.text ?? "";
	};
	return { data, file, folder, options, machine, tools, call, calls };
}

test("doctor names both native tools only after checking both pins, without printing paths or client errors", async () => {
	const { data, tools } = fixture();
	const checked: string[] = [];
	const check = webResearchCheck(data, (binary) => {
		checked.push(binary);
		return true;
	});
	assert.equal(check.required, false);
	assert.deepEqual(await check.run(), {
		status: "pass",
		detail: `Enabled: ${tools.map((tool) => tool.name).join(", ")} (sandbox-exec).`,
	});
	assert.deepEqual(checked, [path("brave-search"), path("firecrawl-local")]);
	const missing = await webResearchCheck(data, (binary) => {
		if (binary === path("firecrawl-local")) {
			throw Error(`private diagnostic: ${binary}`);
		}
		return true;
	}).run();
	assert.equal(missing.status, "warning");
	assert.match(missing.detail, /Missing.*firecrawl-local/);
	assert.doesNotMatch(JSON.stringify(missing), /private diagnostic|\/nix\/store/);
	const untrusted = await webResearchCheck(data, () => false).run();
	assert.equal(untrusted.status, "warning");
	assert.match(untrusted.detail, /Untrusted.*brave-search/);
});

test("doctor distinguishes unsafe permissions and links from an absent approval", async () => {
	const { data, folder, file } = fixture();
	const check = webResearchCheck(data);
	chmodSync(folder, 0o755);
	const directory = await check.run();
	assert.ok(directory.status === "warning" && directory.fix.includes("0700"));
	chmodSync(folder, 0o700);
	chmodSync(file, 0o644);
	const unsafe = await check.run();
	assert.ok(unsafe.status === "warning" && unsafe.fix.includes("0600"));
	unlinkSync(file);
	symlinkSync(join(folder, "missing"), file);
	assert.deepEqual(await check.run(), unsafe);
	unlinkSync(file);
	assert.deepEqual(await check.run(), { status: "pass", detail: "Disabled (no approval)." });
});

test("only an explicit private machine approval enables research for unattended Mac sandboxes", () => {
	const { file, folder, options, machine, tools } = fixture();
	assert.deepEqual(
		tools.map((tool) => tool.name),
		["web_search", "firecrawl_read"],
	);
	assert.deepEqual(webResearchTools({ ...options, attended: true }, machine), []);
	for (const name of ["none", "bwrap"] as const) {
		assert.deepEqual(webResearchTools({ ...options, sandbox: { ...options.sandbox, name } }, machine), []);
	}
	assert.deepEqual(webResearchTools({ attended: false }, machine), []);
	assert.deepEqual(webResearchTools(options, { ...machine, trustedClient: () => false }), []);
	for (const text of [
		"",
		approval.trim(),
		`${approval}extra`,
		approval.replace("/nix/store", "/tmp"),
		approval.replace("brave-search", "other"),
	]) {
		writeFileSync(file, text);
		assert.equal(webGrant(folder), undefined);
	}
	writeFileSync(file, approval);
	chmodSync(file, 0o644);
	assert.equal(webGrant(folder), undefined);
	chmodSync(file, 0o600);
	const other = join(folder, "other");
	linkSync(file, other);
	assert.equal(webGrant(folder), undefined);
	unlinkSync(file);
	symlinkSync(other, file);
	assert.equal(webGrant(folder), undefined);
});

test("only fixed arguments reach the host; cancellation and revoked approval prevent calls", async () => {
	const { file, calls, call } = fixture();
	for (const query of ["--help", "a\nb", " ", "x".repeat(321), 1]) {
		assert.match(await call(0, { query }), /Expected/);
	}
	for (const url of [
		"http://example.org",
		"https://127.0.0.1",
		"https://a.local",
		"https://peer.lab.ts.net",
		"https://a.com/?value",
		"https://user@example.com",
		"https://a.com/#fragment",
		"https://a.com:999",
	]) {
		assert.match(await call(1, { url }), /Expected/);
	}
	await call(0, { query: "x", args: [] });
	await call(0, { query: "x" }, AbortSignal.abort());
	assert.equal(calls.length, 0);
	const query = "public site:example.org";
	const url = "https://example.org/page";
	assert.match(await call(0, { query }), /Untrusted web content/);
	assert.match(await call(1, { url }), /external result/);
	unlinkSync(file);
	assert.match(await call(1, { url }), /No verified result/);
	assert.deepEqual(calls, [
		[path("brave-search"), "--json", "--no-cache", "-n", "5", query],
		[path("firecrawl-local"), url],
	]);
});

test("a run counts provider failures, hides diagnostics, rejects overlap and caps returned content", async () => {
	const { machine, call } = fixture();
	let attempts = 0;
	machine.invoke = async () => {
		attempts++;
		throw Error("private error details");
	};
	for (let i = 0; i < 13; i++) {
		assert.equal(
			await call(0, { query: "example" }),
			"No verified result. Access, capacity, time or the provider prevented this request.",
		);
	}
	assert.equal(attempts, 12);
	machine.invoke = async () => "a".repeat(40_000);
	const read = () => call(1, { url: "https://example.org" });
	const first = read();
	assert.match(await read(), /No verified result/);
	const text = await first;
	assert.match(text, /truncated/);
	assert.ok(text.length < 32_100);
});

test("reservations survive new runs, enforce spacing and UTC day caps, and refuse damaged counters", () => {
	const { folder } = fixture();
	const reserve = (now: number) => reserveWebCall(folder, "brave-search", now);
	assert.ok(reserve(100));
	assert.ok(!reserve(101));
	for (let i = 1; i < 100; i++) {
		assert.ok(reserve(100 + i * 1100));
	}
	assert.ok(!reserve(200000));
	assert.ok(reserveWebCall(folder, "firecrawl-local", 200000));
	assert.ok(!reserveWebCall(folder, "firecrawl-local", 205999));
	assert.ok(reserve(86_400_000));
	writeFileSync(join(folder, "brave-search"), "corrupt");
	assert.ok(!reserve(86_410_000));
});
