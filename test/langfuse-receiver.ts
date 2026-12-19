import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { langfuseOf, traceLane } from "../host/langfuse.ts";
import { type Offer, post } from "../host/langfuse-transport.ts";

export const PATH = "/api/public/otel/v1/traces";
export const PROJECT = "private-project";
export const SECRET = "private-key";

type Post = { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string };

function withMockClock(endpoint: string, print: (line: string) => void) {
	const events = new EventEmitter();
	const pending = new Set<() => void>();
	const worker = Object.assign(events, {
		postMessage(offer: Offer) {
			const stop = post({ endpoint, headers: {}, secrets: [] }, offer, (reason) => {
				pending.delete(stop);
				events.emit("message", { id: offer.id, result: reason ?? "delivered", settledAt: performance.now() });
			});
			pending.add(stop);
		},
		async terminate() {
			for (const stop of pending) {
				stop();
			}
			return 1;
		},
		unref() {},
	});
	return traceLane(worker, print);
}

export async function listen(
	t: TestContext,
	reply = (response: ServerResponse) => {
		response.end("{}");
	},
) {
	const posts: Post[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (text) => {
			body += text;
		});
		request.on("end", () => {
			posts.push({ method: request.method, url: request.url, headers: request.headers, body });
			reply(response);
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const environment = {
		LIMEN_LANGFUSE_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}${PATH}`,
		LIMEN_LANGFUSE_PROJECT_ID: PROJECT,
		LIMEN_LANGFUSE_SECRET_KEY: SECRET,
	};
	const lines: string[] = [];
	const print = (line: string) => lines.push(line);
	return { posts, environment, print, lines, server, port: address.port };
}

export async function receiver(
	t: TestContext,
	reply?: (response: ServerResponse) => void,
	clock: "mock" | "real" = "real",
) {
	const fixture = await listen(t, reply);
	const { environment, print } = fixture;
	const exporter =
		clock === "mock"
			? withMockClock(environment.LIMEN_LANGFUSE_TRACES_ENDPOINT, print)
			: langfuseOf(environment, print);
	assert.ok(exporter);
	t.after(exporter.stop);
	return { ...fixture, exporter };
}
