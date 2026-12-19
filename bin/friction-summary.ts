import { localFriction } from "../machine/local-friction.ts";

try {
	const [from, until, before, after] = process.argv.slice(2);
	if (!from || !until || !(process.argv.length === 4 || (process.argv.length === 6 && before && after))) {
		throw new Error("Unexpected arguments");
	}
	const pair = before && after ? { before, after } : undefined;
	const report = await localFriction(process.env.LIMEN_RUNS_DIR ?? "", from, until, pair);
	console.log(JSON.stringify(report, null, 2));
} catch {
	console.error("Report unavailable. Check LIMEN_RUNS_DIR and the dates or builds: FROM UNTIL [BEFORE AFTER].");
	process.exitCode = 1;
}
