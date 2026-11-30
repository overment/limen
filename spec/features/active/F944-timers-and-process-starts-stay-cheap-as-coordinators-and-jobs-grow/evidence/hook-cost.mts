// Loads the real wake hook against a copied project and reports its CPU and its event-loop blocks (child processes excluded).
// Usage: env -u LIMEN_JOB LIMEN_HOME=<scratch> LIMEN_HERDR=0 HERDR_TAB_ID=<tab> node hook-cost.mts HOOK PROJECT [SECONDS]
// HOOK is `<checkout>/hook/wake.ts`. Never point PROJECT at a live plant: the hook writes markers and reaps dead jobs there.
// Start window: session_start and the first 5 s. Idle window: SECONDS more (default 65, two 30 s refresh cycles).
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [hook = "", cwd = "", seconds = "65"] = process.argv.slice(2);
// The job line the hook drew last: the same records must draw the same line before and after a change.
let status: string | undefined;
const { default: limenWake } = await import(pathToFileURL(resolve(hook)).href);
const handlers = new Map<string, (event: unknown, context: unknown) => void>();
const pi = {
	on(event: string, handler: (event: unknown, context: unknown) => void) {
		handlers.set(event, handler);
	},
	sendUserMessage() {},
	sendMessage() {},
	registerCommand() {},
};
limenWake(pi as never);
const context = {
	cwd: resolve(cwd),
	isIdle: () => false,
	sessionManager: { getSessionId: () => "01a1ffff-0000-7000-8000-000000000001" },
	ui: {
		notify() {},
		setStatus(_key: string, value: string | undefined) {
			status = value;
		},
	},
};
// A 5 ms ticker: a gap past its period is time the event loop was blocked.
const PERIOD = 5;
let blocks: number[] = [];
let last = performance.now();
const ticker = setInterval(() => {
	const now = performance.now();
	if (now - last - PERIOD > 10) {
		blocks.push(now - last - PERIOD);
	}
	last = now;
}, PERIOD);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const window = async (ms: number) => {
	blocks = [];
	const cpu = process.cpuUsage();
	const started = performance.now();
	await pause(ms);
	const used = process.cpuUsage(cpu);
	const wall = performance.now() - started;
	return {
		cpuMs: Math.round((used.user + used.system) / 1e3),
		corePct: +((((used.user + used.system) / 1e3) * 100) / wall).toFixed(2),
		longestBlockMs: Math.round(Math.max(0, ...blocks)),
		blocksOver10ms: blocks.length,
		blockedMs: Math.round(blocks.reduce((sum, ms) => sum + ms, 0)),
	};
};
await pause(500);
const cpu = process.cpuUsage();
const started = performance.now();
handlers.get("session_start")?.({}, context);
const sessionStartSyncMs = Math.round(performance.now() - started);
const startCpu = process.cpuUsage(cpu);
last = performance.now();
const start = await window(5_000);
start.cpuMs += Math.round((startCpu.user + startCpu.system) / 1e3);
const idle = await window(Number(seconds) * 1_000);
clearInterval(ticker);
console.log(JSON.stringify({ project: cwd, sessionStartSyncMs, start, idle, status }));
process.exit(0);
