import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from "node:worker_threads";
import { isRecord } from "../apps/api.ts";
import type { Attempt } from "./attempt-trace.ts";
import { secretsOfTheMachine } from "./engine.ts";
import { DEADLINE_MS, type Failure, knownFailure, type Offer, type Receiver } from "./langfuse-transport.ts";
import type { Environment } from "./limen-home.ts";

type Drop =
	| Failure
	| "full"
	| "duplicate (not submitted)"
	| "closed (not submitted)"
	| "draining (not submitted)"
	| "handoff failed (not submitted)"
	| "shutdown (delivery unknown)"
	| "worker failed (delivery unknown)"
	| "invalid reply (delivery unknown)"
	| "timeout (worker; delivery unknown)";
type Delivery = { readonly offeredAt: number; readonly settled: (reason?: Drop) => void };
export type SendTrace = (
	repositoryId: number | undefined,
	attempt: Attempt,
	record?: string,
	delivery?: Delivery,
) => void;
type Exporter = { readonly send: SendTrace; readonly stop: () => void };
type Print = (line: string) => void;
type Lane = Pick<Worker, "terminate" | "unref"> & {
	postMessage(offer: Offer): void;
	on(event: "message" | "messageerror" | "error" | "exit", receive: (message: unknown) => void): void;
};
type Slot = {
	readonly key: string;
	readonly offeredAt: number;
	readonly due: number;
	readonly finish: (reason?: Drop) => void;
};

const MOST_PENDING = 4;
const ACK_DRAIN_MS = 250;
const TIMEOUT = "timeout (worker; delivery unknown)";
const LOOPBACK = ["127.0.0.1", "[::1]"];
const PROJECT = /^[a-zA-Z0-9_-]{1,128}$/;
const SECRET = /^[a-zA-Z0-9._-]{1,512}$/;

function report(print: Print, line: string): void {
	try {
		print(line);
	} catch {
		return;
	}
}

function receiverOf(environment: Environment, print: Print): Receiver | undefined {
	const {
		LIMEN_LANGFUSE_TRACES_ENDPOINT: endpoint,
		LIMEN_LANGFUSE_PROJECT_ID: project,
		LIMEN_LANGFUSE_SECRET_KEY: secret,
	} = environment;
	if (!endpoint && !project && !secret) {
		return undefined;
	}
	const url = URL.parse(endpoint ?? "");
	if (
		!url ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!project ||
		!PROJECT.test(project) ||
		!secret ||
		!SECRET.test(secret) ||
		(url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.includes(url.hostname)))
	) {
		report(print, "Langfuse export disabled: invalid or incomplete configuration.");
		return undefined;
	}
	return {
		endpoint: url.href,
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${secret}`,
			"langfuse-project-id": project,
			"x-langfuse-ingestion-version": "4",
		},
		secrets: [...new Set([...secretsOfTheMachine(environment), secret])],
	};
}

function guard(due: number, expired: () => void) {
	let timer = setTimeout(
		() => {
			timer = setTimeout(expired, ACK_DRAIN_MS).unref();
		},
		Math.ceil(due - performance.now()),
	).unref();
	return () => clearTimeout(timer);
}

function reply(message: unknown, pending: Map<number, Slot>): boolean {
	if (!isRecord(message) || typeof message.id !== "number") {
		return false;
	}
	const slot = pending.get(message.id);
	const { result, settledAt } = message;
	if (
		!slot ||
		typeof settledAt !== "number" ||
		!Number.isFinite(settledAt) ||
		settledAt < slot.offeredAt ||
		settledAt > performance.now()
	) {
		return false;
	}
	if (result === "delivered") {
		slot.finish(settledAt < slot.due ? undefined : TIMEOUT);
	} else if (knownFailure(result)) {
		slot.finish(result);
	} else {
		return false;
	}
	return true;
}

function refusal(pending: Map<number, Slot>, key: string, offeredAt: number): Drop | undefined {
	const now = performance.now();
	if (!Number.isFinite(offeredAt) || offeredAt > now) {
		return "invalid metadata";
	}
	if (offeredAt + DEADLINE_MS <= now) {
		return "timeout (not submitted)";
	}
	for (const slot of pending.values()) {
		if (slot.due <= now) {
			return "draining (not submitted)";
		}
		if (slot.key === key) {
			return "duplicate (not submitted)";
		}
	}
	return pending.size >= MOST_PENDING ? "full" : undefined;
}

export function traceLane(worker: Lane, print: Print, replies?: MessagePort): Exporter {
	const pending = new Map<number, Slot>();
	let sequence = 0;
	let closed = false;
	function close(reason: Drop) {
		if (closed) {
			return;
		}
		closed = true;
		replies?.close();
		for (const slot of pending.values()) {
			slot.finish(reason);
		}
		worker.terminate().catch(() => report(print, "Langfuse worker termination unconfirmed."));
		worker.unref();
	}
	function accept(message: unknown) {
		if (!closed && !reply(message, pending)) {
			close("invalid reply (delivery unknown)");
		}
	}
	function collect() {
		if (!replies || closed) {
			return;
		}
		for (let remaining = pending.size; remaining > 0 && !closed; remaining--) {
			const packet = receiveMessageOnPort(replies);
			if (!packet) {
				return;
			}
			accept(packet.message);
		}
	}
	worker.on("message", accept);
	worker.on("messageerror", () => close("invalid reply (delivery unknown)"));
	worker.on("error", () => close("worker failed (delivery unknown)"));
	worker.on("exit", () => close("worker failed (delivery unknown)"));
	worker.unref();
	return {
		send(repositoryId, attempt, record, delivery) {
			const offeredAt = delivery?.offeredAt ?? performance.now();
			collect();
			const key = `${repositoryId}:${attempt.issue}:${attempt.role}:${attempt.attempt}`;
			const settle = (reason?: Drop) => {
				if (reason) {
					report(print, `Langfuse export dropped: ${reason}.`);
				}
				delivery?.settled(reason);
			};
			const refused = closed ? "closed (not submitted)" : refusal(pending, key, offeredAt);
			if (refused) {
				settle(refused);
				return;
			}
			const id = ++sequence;
			const due = offeredAt + DEADLINE_MS;
			const cancel = guard(due, () => close(TIMEOUT));
			const finish = (reason?: Drop) => {
				cancel();
				pending.delete(id);
				settle(reason);
			};
			pending.set(id, { key, offeredAt, due, finish });
			try {
				worker.postMessage({ id, offeredAt, repositoryId, attempt, record });
			} catch {
				finish("handoff failed (not submitted)");
			}
		},
		stop: () => close("shutdown (delivery unknown)"),
	};
}

export function langfuseOf(environment: Environment, print: Print): Exporter | undefined {
	try {
		const receiver = receiverOf(environment, print);
		if (!receiver) {
			return undefined;
		}
		const { port1, port2 } = new MessageChannel();
		const worker = new Worker(new URL("./langfuse-worker.ts", import.meta.url), {
			workerData: { receiver, replies: port2 },
			transferList: [port2],
			env: {},
			execArgv: [],
			argv: [],
			stdout: true,
			stderr: true,
			resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 },
		});
		port1.on("message", (message: unknown) => worker.emit("message", message));
		port1.on("messageerror", () => worker.emit("messageerror"));
		port1.unref();
		return traceLane(worker, print, port1);
	} catch {
		report(print, "Langfuse export disabled: worker unavailable.");
		return undefined;
	}
}
