import { parseArgs } from "node:util";
import { runTime } from "../machine/run-time.ts";

try {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: { tests: { type: "string" } } });
	const [from, until, repository, ...unexpected] = positionals;
	if (!from || !until || unexpected.length > 0) {
		throw new Error("Unexpected arguments");
	}
	const report = await runTime(process.env.LIMEN_RUNS_DIR ?? "", from, until, { repository, tests: values.tests });
	console.log(JSON.stringify(report, null, 2));
} catch {
	console.error("Report unavailable. Check LIMEN_RUNS_DIR and: FROM UNTIL [OWNER/REPO] [--tests PATTERN].");
	process.exitCode = 1;
}
