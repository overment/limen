import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import type { RequestOptions } from "node:https";
import { join } from "node:path";
import { Readable } from "node:stream";
import { ReadableStream } from "node:stream/web";
import { test } from "node:test";
import { meshyTools } from "../extension/meshy.ts";
import type { SandboxSettings } from "../extension/sandbox-settings.ts";
import { meshyCheck } from "../machine/check-machine.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const KEY = "synthetic-meshy-secret";
const API = "https://api.meshy.ai/openapi/v2";
const URL_OF_ASSET = "https://assets.meshy.ai/tasks/task/output/a.glb?Expires=123&Signature=private-signature";
const task = {
	id: "task",
	type: "animate",
	status: "SUCCEEDED",
	progress: 100,
	output: { animation_glb_url: URL_OF_ASSET },
};
const download = { id: "task", file: "animation.glb", folder: "assets" };
const generate = { type: "text-to-3d", prompt: "a toy robot" };
const PNG = Buffer.from("89504e470d0a1a0a", "hex");

type Reply = (url: string) => Response;

async function fixture(reply: Reply = () => Response.json(task)) {
	const data = realpathSync(tempFolderOfATest("limen-meshy-"));
	const folder = join(data, "meshy");
	const code = join(data, "runs", "work", "code");
	const assets = join(code, "assets");
	const output = join(assets, download.file);
	mkdirSync(assets, { recursive: true });
	mkdirSync(folder, { mode: 0o700 });
	const approval = join(folder, "approval");
	const key = join(folder, "key");
	writeFileSync(approval, "all-sandboxed-repositories\n", { mode: 0o600 });
	writeFileSync(key, `${KEY}\n`, { mode: 0o600 });
	const sandbox: SandboxSettings = {
		name: "sandbox-exec",
		hidden: [join(data, "config"), data],
		readOnly: [],
		writable: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
	};
	const requests: { url: string; init: RequestOptions; headers: Headers; body: string | undefined }[] = [];
	const start = () =>
		meshyTools({ sandbox, attended: false }, code, (url, init, receive) => {
			const headers = new Headers();
			return {
				once() {},
				setHeader: (name, value) => headers.set(name, value),
				end(body) {
					requests.push({ url, init, headers, body });
					const response = reply(url);
					receive(
						Object.assign(Readable.from(response.body ?? []), {
							statusCode: response.status,
							headers: Object.fromEntries(response.headers),
						}),
					);
				},
			};
		});
	const tools = await start();
	const call = async (operation: string, input: Record<string, unknown>, signal?: AbortSignal) => {
		const tool = tools.find(({ name }) => name === `meshy_${operation}`);
		assert.ok(tool);
		const result = await tool.execute("id", input, signal, undefined, {});
		assert.doesNotMatch(JSON.stringify(result), /synthetic-meshy-secret|private-signature|assets\.meshy\.ai/);
		return result.content[0]?.text ?? "";
	};
	return { data, code, assets, output, folder, approval, key, requests, call, start };
}

test("doctor and registration agree on private approval, file modes, links and removal", async () => {
	const { data, folder, approval, key, start } = await fixture();
	const check = meshyCheck(data);
	async function state(expected: RegExp, count = 0) {
		const finding = await check.run();
		assert.match(finding.detail, expected);
		assert.doesNotMatch(JSON.stringify(finding), /synthetic-meshy-secret/);
		if (finding.status === "warning") {
			assert.match(finding.fix, /0600/);
		}
		assert.equal((await start()).length, count);
	}
	await state(/Enabled/, 3);
	for (const path of [key, approval, folder]) {
		chmodSync(path, 0o755);
		await state(/Invalid/);
		chmodSync(path, path === folder ? 0o700 : 0o600);
		renameSync(path, `${path}.real`);
		symlinkSync(`${path}.real`, path);
		await state(/Invalid/);
		unlinkSync(path);
		renameSync(`${path}.real`, path);
	}
	linkSync(key, `${key}.hard`);
	await state(/Invalid/);
	unlinkSync(`${key}.hard`);
	for (const invalid of ["", `Bearer ${KEY}`, `${KEY}\nextra`, "z".repeat(513)]) {
		writeFileSync(key, invalid);
		await state(/Invalid/);
	}
	unlinkSync(key);
	await state(/Invalid/);
	writeFileSync(key, KEY, { mode: 0o600 });
	writeFileSync(approval, KEY);
	await state(/Invalid/);
	unlinkSync(approval);
	await state(/Disabled/);
});

test("removing approval or changing key permissions stops every already registered tool", async () => {
	const { approval, key, requests, call } = await fixture();
	chmodSync(key, 0o644);
	assert.match(await call("generate", generate), /approval unavailable/);
	chmodSync(key, 0o600);
	unlinkSync(approval);
	assert.match(await call("generate", generate), /approval unavailable/);
	assert.match(await call("status", { id: "task" }), /approval unavailable/);
	assert.match(await call("download", download), /approval unavailable/);
	assert.equal(requests.length, 0);
});

test("each paid attempt is one v2 POST and returns only the ID; attempt seven cannot reach Meshy", async () => {
	const { code, call, requests } = await fixture(() => Response.json({ id: "created", input: KEY }, { status: 202 }));
	writeFileSync(join(code, "image.png"), PNG);
	const motion = { prompt: "a bow", duration: 2.5 };
	const rig = { input_task_id: "model" };
	const clip = { rig_task_id: "rig", motion_task_id: "motion" };
	const preset = { rig_task_id: "rig", action_id: 0 };
	const model = {
		texture_model: "meshy-7",
		should_remesh: true,
		target_polycount: 30000,
		target_formats: ["glb", "fbx"],
	};
	const cases = [
		[generate, { prompt: generate.prompt, ...model }],
		[
			{ type: "image-to-3d", image: "image.png" },
			{ image_url: `data:image/png;base64,${PNG.toString("base64")}`, ...model },
		],
		[{ type: "rigging", ...rig }, rig],
		[
			{ type: "text-to-motion", ...motion },
			{ ...motion, mode: "swift" },
		],
		[{ type: "animations", ...clip }, clip],
		[{ type: "animations", ...preset }, preset],
	] as const;
	for (const [input, body] of cases) {
		assert.equal(await call("generate", input), "created");
		const last = requests.at(-1);
		assert.equal(last?.url, `${API}/${input.type}`);
		assert.equal(last.init.method, "POST");
		assert.equal(last.init.rejectUnauthorized, true);
		assert.equal(last.headers.get("authorization"), `Bearer ${KEY}`);
		assert.deepEqual(JSON.parse(String(last.body)), body);
		assert.ok(last.init.signal);
	}
	assert.equal(await call("generate", generate), "meshy_generate limit reached (6 attempts per run).");
	assert.equal(requests.length, 6);
});

test("unknown tasks, URL parameters, path injection and malformed bodies never reach the provider", async () => {
	const { call, requests } = await fixture();
	for (const input of [
		{ type: "remesh" },
		{ ...generate, webhook_url: URL_OF_ASSET },
		{ type: "image-to-3d", image: URL_OF_ASSET },
		{ type: "rigging", input_task_id: "../tasks" },
		{ type: "text-to-motion", prompt: "hi", duration: 2.1 },
		{ type: "animations", rig_task_id: "rig", motion_task_id: "clip", action_id: 5 },
	]) {
		assert.match(await call("generate", input), /Invalid|No verified/);
	}
	assert.match(await call("status", { id: "../balance" }), /Invalid/);
	assert.match(await call("download", { ...download, url: URL_OF_ASSET }), /Invalid/);
	assert.equal(requests.length, 0);
});

test("image input refuses traversal, links even within the checkout, non-images and oversized files", async () => {
	const { call, requests, code, assets } = await fixture();
	const image = join(assets, "image.png");
	writeFileSync(image, PNG);
	writeFileSync(join(code, "..", "outside.png"), PNG);
	symlinkSync(image, join(code, "alias.png"));
	symlinkSync(assets, join(code, "linked"));
	writeFileSync(join(code, "fake.png"), "not an image");
	for (const path of ["../outside.png", image, "alias.png", "linked/image.png", "fake.png"]) {
		assert.match(await call("generate", { type: "image-to-3d", image: path }), /Invalid|No verified/);
	}
	truncateSync(image, 8 * 1024 * 1024 + 1);
	assert.match(await call("generate", { type: "image-to-3d", image: "assets/image.png" }), /Invalid/);
	assert.equal(requests.length, 0);
});

test("polling hides raw results; download rereads the task and fetches only its signed file without credentials", async () => {
	let status = "IN_PROGRESS";
	const { call, requests, output } = await fixture((url) =>
		url === URL_OF_ASSET ? new Response("bytes") : Response.json({ ...task, status, input: KEY }),
	);
	assert.deepEqual(JSON.parse(await call("status", { id: "task" })), { status, progress: 100, files: [] });
	assert.match(await call("download", download), /No such/);
	status = "SUCCEEDED";
	assert.deepEqual(JSON.parse(await call("status", { id: "task" })), { status, progress: 100, files: [download.file] });
	assert.match(await call("download", download), /Saved/);
	assert.equal(readFileSync(output, "utf8"), "bytes");
	assert.deepEqual(
		requests.map(({ url }) => url),
		[...Array(4).fill(`${API}/tasks/task`), URL_OF_ASSET],
	);
	for (const { url, init, headers } of requests) {
		assert.equal(init.method, "GET");
		assert.equal(init.rejectUnauthorized, true);
		assert.equal(headers.get("authorization"), url === URL_OF_ASSET ? null : `Bearer ${KEY}`);
	}
});

test("model, rig, basic animations and standalone motion appear under fixed filenames", async () => {
	const cases = [
		["image-to-3d", { model_urls: { glb: URL_OF_ASSET } }, ["model.glb"]],
		["text-to-3d", { model_urls: { fbx: URL_OF_ASSET } }, ["model.fbx"]],
		[
			"rig",
			{ rigged_character_glb_url: URL_OF_ASSET, basic_animations: { walking_fbx_url: URL_OF_ASSET } },
			["rig.glb", "walking.fbx"],
		],
		["text-to-motion", { motion_format: "bvh", motion_url: URL_OF_ASSET }, ["motion.bvh"]],
	] as const;
	for (const [type, output, expected] of cases) {
		const { call } = await fixture(() => Response.json({ ...task, type, output }));
		assert.deepEqual(JSON.parse(await call("status", { id: "task" })).files, expected);
	}
});

test("no files from foreign IDs, other tasks, unsigned links, other origins, or reflected inputs", async () => {
	let response: object = task;
	const { call, requests, output } = await fixture(() => Response.json(response));
	const links = [
		"http://assets.meshy.ai/a?Signature=x",
		"https://assets.meshy.ai/a",
		"https://assets.meshy.ai@host.test/a?Signature=x",
		`${URL_OF_ASSET}${KEY}`,
	];
	for (response of [
		{ ...task, id: "other" },
		{ ...task, type: "video-to-motion" },
		{ ...task, status: "FAILED" },
		{ ...task, input: task.output, output: null },
		...links.map((animation_glb_url) => ({ ...task, output: { animation_glb_url } })),
	]) {
		assert.doesNotMatch(await call("download", download), /Saved/);
	}
	assert.deepEqual([...new Set(requests.map(({ url }) => url))], [`${API}/tasks/task`]);
	assert.equal(existsSync(output), false);
});

test("the final exclusive open refuses links swapped in during download, escapes, and existing files", async () => {
	let swap = () => {};
	const { call, code, assets, output, data } = await fixture((url) => {
		if (url === URL_OF_ASSET) {
			swap();
			return new Response("new");
		}
		return Response.json(task);
	});
	for (const folder of ["..", data, ".git"]) {
		assert.doesNotMatch(await call("download", { ...download, folder }), /Saved/);
	}
	writeFileSync(output, "old");
	assert.match(await call("download", download), /No verified/);
	assert.equal(readFileSync(output, "utf8"), "old");
	unlinkSync(output);
	const outside = join(data, download.file);
	symlinkSync(outside, output);
	assert.match(await call("download", download), /No verified/);
	unlinkSync(output);
	swap = () => {
		renameSync(assets, join(code, "before"));
		symlinkSync(data, assets);
	};
	assert.match(await call("download", download), /No verified/);
	assert.ok(existsSync(join(code, "before")));
	assert.equal(existsSync(outside), false);
});

test("oversized, redirected or secret-bearing asset bodies leave no file, even without Content-Length", async () => {
	const chunk = new Uint8Array(1024 * 1024);
	const stream = new ReadableStream({
		start(controller) {
			for (let i = 0; i < 65; i++) {
				controller.enqueue(chunk);
			}
			controller.close();
		},
	});
	for (const body of [
		new Response(stream),
		new Response("small", { headers: { "content-length": "999999999" } }),
		Response.redirect("https://other.example"),
		new Response(KEY),
	]) {
		const { call, output } = await fixture((url) => (url === URL_OF_ASSET ? body : Response.json(task)));
		assert.match(await call("download", download), /No verified/);
		assert.equal(existsSync(output), false);
	}
});

test("network errors, rejected requests and an echoed key never escape or refund an uncertain creation", async () => {
	let count = 0;
	const { call, requests } = await fixture(() => {
		count++;
		if (count === 1) {
			throw Error(KEY);
		}
		return count === 2 ? new Response(KEY, { status: 403 }) : Response.json({ id: KEY });
	});
	assert.match(await call("generate", generate, AbortSignal.abort()), /No verified/);
	for (let i = 0; i < 6; i++) {
		assert.match(await call("generate", generate), /No verified/);
	}
	assert.match(await call("generate", generate), /limit reached/);
	assert.equal(requests.length, 6);
});

test("the API never forwards a bearer to redirects or sends the key in a URL or body", async () => {
	const { call, requests } = await fixture(() => Response.redirect(URL_OF_ASSET));
	assert.match(await call("status", { id: KEY }), /No verified/);
	assert.match(await call("generate", { ...generate, prompt: KEY }), /No verified/);
	assert.equal(requests.length, 0);
	assert.match(await call("generate", generate), /No verified/);
	assert.deepEqual(
		requests.map(({ url }) => url),
		[`${API}/text-to-3d`],
	);
});

test("parallel calls cannot race the last paid attempt", async () => {
	const { call, requests } = await fixture();
	for (let i = 0; i < 5; i++) {
		assert.equal(await call("generate", generate), task.id);
	}
	const [created, concurrent] = await Promise.all([call("generate", generate), call("generate", generate)]);
	assert.equal(created, task.id);
	assert.match(concurrent, /in progress/);
	assert.match(await call("generate", generate), /limit reached/);
	assert.equal(requests.length, 6);
});

test("status and download each have their own run limit", async () => {
	const { call, requests } = await fixture(() => Response.json({ ...task, status: "PENDING" }));
	for (let i = 0; i < 120; i++) {
		assert.match(await call("status", { id: "task" }), /PENDING/);
	}
	assert.match(await call("status", { id: "task" }), /limit reached/);
	for (let i = 0; i < 24; i++) {
		assert.match(await call("download", download), /No such/);
	}
	assert.match(await call("download", download), /limit reached/);
	assert.equal(requests.length, 144);
});
