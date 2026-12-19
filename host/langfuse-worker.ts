import { type MessagePort, parentPort, workerData } from "node:worker_threads";
import { type Offer, post, type Receiver } from "./langfuse-transport.ts";

const port = parentPort;
if (!port || process.execArgv.length || process.argv.length > 2 || Object.keys(process.env).length) {
	throw new Error("Unexpected trace worker startup");
}
const { receiver, replies }: { receiver: Receiver; replies: MessagePort } = workerData;
port.on("message", (offer: Offer) => {
	post(receiver, offer, (reason) => {
		replies.postMessage({ id: offer.id, result: reason ?? "delivered", settledAt: performance.now() });
	});
});
