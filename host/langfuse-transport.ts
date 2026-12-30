import { Resolver } from "node:dns";
import { once } from "node:events";
import { type ClientRequest, request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import type { LookupFunction } from "node:net";
import { type Attempt, traceOf } from "./attempt-trace.ts";
import { localScoutsIn, scoutOfferIn } from "./local-scout-usage.ts";
import { piUsageIn } from "./pi-usage.ts";

export type Offer = {
	readonly id: number;
	readonly offeredAt: number;
	readonly repositoryId: number | undefined;
	readonly attempt: Attempt;
	readonly record: string | undefined;
};
export type Receiver = {
	readonly endpoint: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly secrets: readonly string[];
};
type Stage = "not submitted" | "awaiting headers; delivery unknown" | "response body; delivery unknown";
type Timeout = `timeout (${Stage}${"" | "; late callback"})`;
const FAILURES = [
	"unavailable (delivery unknown)",
	"unavailable (not submitted)",
	"rejected",
	"invalid metadata",
] as const;
export type Failure = Timeout | (typeof FAILURES)[number];
type End = (reason?: Failure) => void;

export const DEADLINE_MS = 5000;
const LATE_BY_MS = 1000;
const SCAN_DEADLINE_MS = 2000;
const MOST_RESPONSE_BYTES = 4096;
const TIMEOUT =
	/^timeout \((not submitted|awaiting headers; delivery unknown|response body; delivery unknown)(; late callback)?\)$/;

export function knownFailure(reason: unknown): reason is Failure {
	return FAILURES.some((item) => item === reason) || (typeof reason === "string" && TIMEOUT.test(reason));
}

function accepted(body: string): boolean {
	if (!body) {
		return true;
	}
	try {
		const answer = JSON.parse(body);
		return Number(answer.partialSuccess?.rejectedSpans ?? 0) === 0;
	} catch {
		return false;
	}
}

function checkResponse(response: IncomingMessage, end: End): void {
	response.on("error", () => end("unavailable (delivery unknown)"));
	if (response.statusCode !== 200) {
		end("rejected");
		return;
	}
	let body = "";
	let bytes = 0;
	response.on("data", (chunk: Buffer) => {
		bytes += chunk.length;
		if (bytes > MOST_RESPONSE_BYTES) {
			end("rejected");
			return;
		}
		body += chunk.toString();
	});
	response.once("end", () => end(accepted(body) ? undefined : "rejected"));
}

function lookupWith(resolver: Resolver): LookupFunction {
	return (host, options, done) => {
		resolver.resolve4(host, (error, addresses) => {
			if (error || !addresses[0]) {
				done(error ?? new Error(), "");
				return;
			}
			if (options.all) {
				done(
					null,
					addresses.map((address) => ({ address, family: 4 })),
				);
				return;
			}
			done(null, addresses[0], 4);
		});
	};
}

async function usageBeforeDeadline(record: string, shutdown: AbortSignal) {
	const scan = new AbortController();
	const signal = AbortSignal.any([shutdown, scan.signal]);
	const due = performance.now() + SCAN_DEADLINE_MS;
	const deadline = setTimeout(() => scan.abort(), SCAN_DEADLINE_MS).unref();
	try {
		const cancelled = once(signal, "abort").then(() => undefined);
		const usage = await Promise.race([piUsageIn(record, signal), cancelled]);
		return performance.now() < due ? usage : undefined;
	} finally {
		clearTimeout(deadline);
	}
}

export function post(receiver: Receiver, offer: Offer, settled: End): () => void {
	const { offeredAt, record, repositoryId, attempt } = offer;
	const due = offeredAt + DEADLINE_MS;
	let stage: Stage = "not submitted";
	const controller = new AbortController();
	let request: ClientRequest | undefined;
	let resolver: Resolver | undefined;
	let deadline: NodeJS.Timeout | undefined;
	const end: End = (reason) => {
		if (controller.signal.aborted) {
			return;
		}
		controller.abort();
		clearImmediate(start);
		clearTimeout(deadline);
		request?.destroy();
		resolver?.cancel();
		settled(reason);
	};
	const expire = () => {
		const late = performance.now() >= due + LATE_BY_MS;
		end(`timeout (${stage}${late ? "; late callback" : ""})`);
	};
	async function deliver() {
		const remaining = due - performance.now();
		if (remaining <= 0) {
			expire();
			return;
		}
		deadline = setTimeout(expire, Math.ceil(remaining)).unref();
		const usage = record ? await usageBeforeDeadline(record, controller.signal) : undefined;
		const scouts = record && !controller.signal.aborted ? await localScoutsIn(record) : [];
		const offer = record && !controller.signal.aborted ? await scoutOfferIn(record) : undefined;
		if (controller.signal.aborted) {
			return;
		}
		const body = traceOf(repositoryId, attempt, usage, receiver.secrets, scouts, offer);
		const url = new URL(receiver.endpoint);
		const send = url.protocol === "https:" ? https : http;
		resolver = new Resolver();
		if (performance.now() >= due) {
			expire();
			return;
		}
		if (body === undefined) {
			end("invalid metadata");
			return;
		}
		request = send(url, { method: "POST", headers: receiver.headers, agent: false, lookup: lookupWith(resolver) });
		request.on("error", () => end("unavailable (delivery unknown)"));
		request.once("socket", (socket) => socket.unref());
		request.once("response", (response) => {
			stage = "response body; delivery unknown";
			checkResponse(response, end);
		});
		request.once("close", () => end("unavailable (delivery unknown)"));
		if (performance.now() >= due) {
			expire();
			return;
		}
		stage = "awaiting headers; delivery unknown";
		request.end(body);
	}
	const start = setImmediate(() => {
		deliver().catch(() =>
			end(stage === "not submitted" ? "unavailable (not submitted)" : "unavailable (delivery unknown)"),
		);
	});
	return () => end("unavailable (delivery unknown)");
}
