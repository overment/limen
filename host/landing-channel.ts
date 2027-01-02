import type { Duplex } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { repeatedKeys } from "../extension/references.ts";
import { fieldsOf, oneObjectOrItsFault } from "../github/api-json.ts";
import type { LandingTools } from "./landing-tools.ts";

const MOST_CALLS = 30;
const MOST_LINE_BYTES = 16 * 1024;
const MOST_REPLY_BYTES = 128 * 1024;

function requestOf(line: string, next: number) {
	if (Buffer.byteLength(line) > MOST_LINE_BYTES || next > MOST_CALLS) {
		throw Error("Landing request exceeds its budget");
	}
	const request = oneObjectOrItsFault(line);
	if (typeof request === "string" || repeatedKeys(line, request)) {
		throw Error("Invalid landing request");
	}
	if (!next && request.ready === true && Object.keys(request).length === 1) {
		return undefined;
	}
	const { id, name, args } = request;
	if (!next || id !== next || typeof name !== "string" || Object.keys(request).length !== 3) {
		throw Error("Unverified landing request");
	}
	return { id, name, args: fieldsOf(args, "landing arguments") };
}

async function serve(stream: Duplex, tools: LandingTools, stop: AbortSignal) {
	stream.setEncoding("utf8");
	stream.write(`${JSON.stringify({ tools: tools.tools })}\n`);
	let next = 0;
	let remaining = MOST_REPLY_BYTES;
	let partial = "";
	for await (const part of stream) {
		const lines = (partial + part).split("\n");
		partial = lines.pop() ?? "";
		if (Buffer.byteLength(partial) > MOST_LINE_BYTES) {
			throw Error("Oversized landing request");
		}
		for (const line of lines) {
			stop.throwIfAborted();
			const request = requestOf(line, next++);
			if (!request) {
				continue;
			}
			await setImmediate(undefined, { signal: stop });
			const { id, name, args } = request;
			const result = remaining > 0 ? await tools.run(name, args, stop) : undefined;
			remaining -= Buffer.byteLength(result ?? "");
			const text = remaining < 0 || result === undefined ? "Evidence budget reached. Decide or abstain." : result;
			stream.write(`${JSON.stringify({ id, text })}\n`);
		}
	}
	if (!next || partial) {
		throw Error("Landing tools did not start or disconnected mid-request");
	}
}

export function landingChannel(tools: LandingTools, stop: AbortSignal) {
	const cancel = new AbortController();
	const signal = AbortSignal.any([stop, cancel.signal]);
	let done: Promise<boolean> | undefined;
	const channel = (stream: Duplex) => {
		done = serve(stream, tools, signal).then(
			() => true,
			() => {
				cancel.abort();
				stream.destroy();
				return false;
			},
		);
	};
	async function confirm() {
		if (!(await done) || signal.aborted) {
			throw Error("Landing tool session could not be verified");
		}
	}
	return { channel, signal, confirm, close: () => cancel.abort() };
}
