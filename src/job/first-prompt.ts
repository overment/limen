import { join, resolve } from "node:path";
import { readOptional } from "../project/inherit.ts";

// The project may keep reminders beside its other Limen guidance. Limen shows them and never parses them.
const REMINDERS = ".agents/limen/reminders.md";
export const COMPLAINTS = "spec/complain.md";

/** Added once, to the first prompt of each job, a continued one too: the project reminders and the complaint step. */
export function jobStart(jobDir: string): string {
	const root = resolve(jobDir, "..", "..", "..");
	const reminders = projectReminders(root);
	return [
		...(reminders
			? [`[limen] Project reminders (${reminders.path}):`, reminders.text, "Follow each binding reminder."]
			: []),
		complaintStep(root, "Do not mention this step in your final message."),
	].join("\n");
}

/**
 * The step about complaints (F963): one per job in its first prompt, and one per coordinator wake run that leaves
 * the coordinator no running job. `limen complain` writes the line; the agent writes only the sentence.
 */
export function complaintStep(root: string, close: string): string {
	return [
		"[limen] Before you end, decide if you have a real complaint about the system you worked in: Limen, this project, " +
			"its tools, its docs, or the workflow. A real complaint is a problem that you met in this session " +
			"and that made the work slower, harder, or less safe.",
		`If yes, run \`limen complain "<one plain sentence: what is bad and why>"\` once for each complaint. ` +
			`Limen appends one line with the time, your session id and the tags to ${join(root, COMPLAINTS)}. ` +
			"Do not edit that file.",
		"If no, write nothing. Do not make up a complaint. Do not write again a complaint that you already wrote.",
		close,
	].join("\n");
}

/** The reminders of the project root. Absent or empty means none. */
function projectReminders(root: string): { readonly path: string; readonly text: string } | undefined {
	const path = join(root, REMINDERS);
	const text = readOptional(path)?.trim();
	return text ? { path, text } : undefined;
}
