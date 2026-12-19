import type { Server } from "node:http";

export const LOOPBACK = "127.0.0.1";

export async function listenOnLoopback(server: Server, port: number): Promise<number> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, LOOPBACK, () => resolve());
	});
	const address = server.address();
	return typeof address === "object" && address !== null ? address.port : port;
}

export async function closeNow(server: Server): Promise<void> {
	await new Promise<void>((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections();
	});
}
