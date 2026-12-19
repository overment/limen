import { statfsSync, statSync } from "node:fs";
import type { Environment } from "./limen-home.ts";

const GIB = 1024n ** 3n;
type Sample = { readonly available: bigint; readonly size: bigint };
export type ReadDisk = (root: string) => Sample;

export const readDisk: ReadDisk = (root) => {
	const { bavail, blocks, bsize } = statfsSync(root, { bigint: true });
	if (bsize <= 0n || blocks <= 0n || bavail < 0n || bavail > blocks) {
		throw Error("Unknown free space");
	}
	return { available: bavail * bsize, size: blocks * bsize };
};

function whole(value: string) {
	if (!/^(0|[1-9]\d{0,8})$/.test(value)) {
		throw Error("Invalid reserve");
	}
	return BigInt(value);
}

const larger = (a: bigint, b: bigint) => (a > b ? a : b);

export function diskReport(root: string, environment: Environment, read = readDisk) {
	try {
		const reserve = whole(environment.LIMEN_RESERVE_GIB ?? "0") * GIB;
		const percent = whole(environment.LIMEN_RESERVE_PERCENT ?? "5");
		if (percent > 98n || (percent === 0n && reserve === 0n)) {
			return { state: "invalid" } as const;
		}
		const { available, size } = read(root);
		const onePercent = (size + 99n) / 100n;
		const pause = larger(reserve, (size * percent + 99n) / 100n);
		const resume = pause + onePercent;
		const above = available < resume ? "warning" : "healthy";
		const state = available <= pause ? "low" : above;
		return { state, available: String(available), pause: String(pause), resume: String(resume) } as const;
	} catch {
		return { state: "unknown" } as const;
	}
}

export function diskAdmission(root: string, environment: Environment, print: (line: string) => void, read = readDisk) {
	let device: bigint | undefined;
	let paused = true;
	let previous: string | undefined;
	const sample: ReadDisk = (path) => {
		const here = statSync(path, { bigint: true }).dev;
		device ??= here;
		if (here !== device) {
			throw Error("Runs volume changed");
		}
		return read(path);
	};
	return () => {
		const report = diskReport(root, environment, sample);
		if (report.state !== "warning") {
			paused = report.state !== "healthy";
		}
		if (previous !== report.state && (previous !== undefined || paused)) {
			const action = paused ? "new claims paused" : "new claims allowed";
			const detail = "available" in report ? ` ${report.available} bytes available; resume at ${report.resume}.` : "";
			print(`Runs disk ${report.state}: ${action}.${detail}`);
		}
		previous = report.state;
		return !paused;
	};
}
