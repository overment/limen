import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandEnvironment, sandboxPlanOf } from "../extension/sandbox-plan.ts";

const LONGEST_TEST_MS = 120_000;
const VERSION = "1.0.0";
const TARBALL_IN_A_PATH = /^\/([a-z]+)\/-\/[a-z]+-[0-9.]+\.tgz$/;
const NPM_ASKS_ONLY_FOR_PACKAGES = { npm_config_audit: "false", npm_config_fund: "false" };
const NPM_SAYS_NOTHING_OF_ITS_OWN_VERSION = { npm_config_update_notifier: "false" };

type Registry = { readonly url: string; readonly asked: string[]; readonly integrityOf: (name: string) => string };

function tarballOf(folder: string, name: string): Buffer {
	const stage = join(folder, `stage-${name}`);
	mkdirSync(join(stage, "package"), { recursive: true });
	writeFileSync(join(stage, "package", "package.json"), JSON.stringify({ name, version: VERSION }));
	const file = join(folder, `${name}.tgz`);
	const packed = spawnSync("tar", ["-czf", file, "-C", stage, "package"], { encoding: "utf8" });
	assert.equal(packed.status, 0, packed.stderr);
	return readFileSync(file);
}

async function registryWith(folder: string, names: readonly string[]) {
	const tarballs = new Map(names.map((name) => [name, tarballOf(folder, name)]));
	const asked: string[] = [];
	const server = createServer((request, response) => {
		const name = TARBALL_IN_A_PATH.exec(request.url ?? "")?.[1] ?? "";
		const tarball = tarballs.get(name);
		if (tarball === undefined) {
			response.writeHead(404, { "content-type": "application/json" }).end("{}");
			return;
		}
		asked.push(name);
		response.writeHead(200, { "content-type": "application/octet-stream" }).end(tarball);
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	const address = server.address();
	assert.ok(typeof address === "object" && address !== null, "the registry of the test listens on a port");
	const url = `http://127.0.0.1:${address.port}`;
	const integrityOf = (name: string) =>
		`sha512-${createHash("sha512")
			.update(tarballs.get(name) ?? "")
			.digest("base64")}`;
	return { registry: { url, asked, integrityOf }, server };
}

function projectWith(code: string, registry: Registry, names: readonly string[]) {
	const dependencies = Object.fromEntries(names.map((name) => [name, VERSION]));
	const project = { name: "project", version: VERSION, dependencies };
	const locked = names.map((name) => [
		`node_modules/${name}`,
		{
			version: VERSION,
			resolved: `${registry.url}/${name}/-/${name}-${VERSION}.tgz`,
			integrity: registry.integrityOf(name),
		},
	]);
	const lock = {
		...project,
		lockfileVersion: 3,
		requires: true,
		packages: { "": project, ...Object.fromEntries(locked) },
	};
	writeFileSync(join(code, "package.json"), JSON.stringify(project));
	writeFileSync(join(code, "package-lock.json"), JSON.stringify(lock));
}

function aRunOf(base: string, run: string, registry: Registry, names: readonly string[]) {
	const code = join(base, "runs", run, "work", "code");
	const record = join(base, "runs", run, "record");
	for (const folder of [code, record]) {
		mkdirSync(folder, { recursive: true });
	}
	projectWith(code, registry, names);
	const plan = sandboxPlanOf({
		checkout: code,
		record,
		readOnly: [],
		machServices: [],
		localSockets: [],
		shared: join(base, "runs", ".shared"),
		environment: { PATH: process.env.PATH },
		ownerHome: join(base, "owner"),
	});
	return { plan, registry };
}

async function installIn({ plan, registry }: ReturnType<typeof aRunOf>, ...flags: string[]) {
	const ofTheTest = { npm_config_registry: registry.url, ...NPM_ASKS_ONLY_FOR_PACKAGES };
	const variables = { ...ofTheTest, ...NPM_SAYS_NOTHING_OF_ITS_OWN_VERSION };
	const env = commandEnvironment(plan, {}, "sandbox-exec", variables);
	const npm = spawn("npm", ["ci", ...flags], { cwd: plan.code, env, stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	for (const stream of [npm.stdout, npm.stderr]) {
		stream.on("data", (chunk) => {
			output += String(chunk);
		});
	}
	const [status] = await once(npm, "exit");
	assert.equal(status, 0, output);
	return readdirSync(join(plan.code, "node_modules"))
		.filter((name) => !name.startsWith("."))
		.sort();
}

const aBase = () => realpathSync(mkdtempSync(join(tmpdir(), "limen-npm-")));

test("the first npm install of a machine fills the shared cache, the install of a later run downloads no package, and a changed lockfile downloads only the new package", {
	timeout: LONGEST_TEST_MS,
}, async () => {
	const base = aBase();
	const { registry, server } = await registryWith(base, ["alpha", "beta", "gamma"]);
	try {
		const first = aRunOf(base, "r1", registry, ["alpha", "beta"]);
		assert.deepEqual(await installIn(first), ["alpha", "beta"]);
		assert.deepEqual(registry.asked.splice(0).sort(), ["alpha", "beta"]);
		const cache = join(base, "runs", ".shared", "npm-cache");
		assert.equal(existsSync(join(cache, "_cacache")), true, "the cache is in the shared folder");
		assert.equal(existsSync(join(first.plan.home, ".npm", "_cacache")), false, "the home of the run holds no cache");
		assert.ok(readdirSync(join(first.plan.home, ".npm", "_logs")).length > 0, "the logs of npm stay in the run");
		assert.equal(existsSync(join(cache, "_logs")), false, "a run reads no log of npm of another run");

		assert.deepEqual(await installIn(aRunOf(base, "r2", registry, ["alpha", "beta"])), ["alpha", "beta"]);
		assert.deepEqual(registry.asked.splice(0), [], "the second run downloads no package");

		const changed = aRunOf(base, "r3", registry, ["alpha", "beta", "gamma"]);
		assert.deepEqual(await installIn(changed), ["alpha", "beta", "gamma"]);
		assert.deepEqual(registry.asked.splice(0), ["gamma"], "only the package that the lockfile added");
	} finally {
		server.close();
	}
});

test("two runs that install at the same time into an empty shared cache both end well, and a later run installs from that cache with no network", {
	timeout: LONGEST_TEST_MS,
}, async () => {
	const base = aBase();
	const { registry, server } = await registryWith(base, ["alpha", "beta"]);
	try {
		const atOnce = ["r1", "r2"].map((run) => installIn(aRunOf(base, run, registry, ["alpha", "beta"])));
		assert.deepEqual(await Promise.all(atOnce), [
			["alpha", "beta"],
			["alpha", "beta"],
		]);
		registry.asked.splice(0);
		assert.deepEqual(await installIn(aRunOf(base, "r3", registry, ["alpha", "beta"]), "--offline"), ["alpha", "beta"]);
		assert.deepEqual(registry.asked, []);
	} finally {
		server.close();
	}
});
