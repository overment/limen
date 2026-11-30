// Counts .limen/jobs watch events the wake hook would act on. Usage: node watch-rate.mjs JOBS_DIR SECONDS
import { watch } from "node:fs";

const [jobs, seconds = "20"] = process.argv.slice(2);
const progress = (name) => /^[^/]+\/(activity|last-tool)$/.test(name);
const bookkeeping = (name) => /(?:^|\/)notify\/(claims|delivered|unconfirmed|seat)(?:\/|$)/.test(name);
const counts = new Map();
let total = 0;
let acted = 0;
const ticks = new Set();
watch(jobs, { recursive: true }, (_event, filename) => {
	const name = String(filename ?? "").replaceAll("\\", "/");
	total += 1;
	if (progress(name) || bookkeeping(name)) {
		return;
	}
	acted += 1;
	// The hook debounces 50 ms; count distinct 50 ms windows as the upper bound of watcher-triggered sweeps.
	ticks.add(Math.floor(Date.now() / 50));
	const key = name
		.split("/")
		.slice(1)
		.join("/")
		.replace(/[^/]+\.jsonl/, "*.jsonl")
		.replace(/\.\d+\.[0-9a-f]+\.tmp$/, ".PID.HEX.tmp");
	counts.set(key, (counts.get(key) ?? 0) + 1);
});
setTimeout(() => {
	const s = Number(seconds);
	console.log(
		`${total} events, ${acted} schedule a sweep, ${ticks.size} distinct 50ms windows (${(ticks.size / s).toFixed(2)}/s)`,
	);
	for (const [key, n] of [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
		console.log(`${String(n).padStart(6)} ${key}`);
	}
	process.exit(0);
}, Number(seconds) * 1000);
