import { basename, join, resolve } from "node:path";
import { readOptional } from "../project/inherit.ts";

const OPEN = "open-checks";
const SHOWN = 10;

/**
 * The strict ticket check of `limen land` on the tickets the job's branch adds or changes, as open items, so a bad
 * ticket shows at the job's end and not at its land (F971). A reviewer's branch is its candidate's, so it gets none.
 * The land module loads only here: the finish hook and the wrapper import this file, and the land graph is large.
 */
export async function ticketCheckOpen(jobDir: string): Promise<string[]> {
	const branch = readOptional(join(jobDir, "branch"))?.trim();
	if (!branch || readOptional(join(jobDir, "role"))?.trim() === "reviewer") {
		return [];
	}
	const root = resolve(jobDir, "..", "..", "..");
	const repo = readOptional(join(jobDir, "repo"))?.trim();
	try {
		const { landTicketCheck } = await import("../commands/land.ts");
		const gate = await landTicketCheck(repo ? join(root, repo) : root, root, branch, "HEAD", basename(jobDir));
		return gate.ok
			? []
			: gate.lines.filter((line) => /^(error|fix:) /.test(line)).map((line) => `ticket check: ${line}`);
	} catch {
		// A check that cannot run here runs again at the land, which refuses a failing ticket.
		return [];
	}
}

/** The open items a done job recorded, as wake lines: at most ten, then a count of the rest. */
export function openChecks(jobDir: string): string[] {
	const open = (readOptional(join(jobDir, OPEN)) ?? "").split("\n").filter(Boolean);
	const more = open.length > SHOWN ? [`… ${open.length - SHOWN} more in ${join(jobDir, OPEN)}`] : [];
	return [...open.slice(0, SHOWN).map((line) => `- ${line}`), ...more];
}
