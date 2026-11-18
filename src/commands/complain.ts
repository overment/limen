import {
	closeSync,
	existsSync,
	fstatSync,
	linkSync,
	mkdirSync,
	openSync,
	readSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { SESSION_ID } from "../job/job.ts";
import { COMPLAINTS } from "../job/task-note.ts";
import { isGitRepository, limenRoot, workspaceRoot } from "../project/git.ts";
import { jobFolderPlant, registeredProjects } from "../project/seat.ts";

const TITLE = "# Complaints\n";

/**
 * `limen complain "sentence" …` (F963): each sentence becomes one line at the end of the plant's `spec/complain.md`.
 * The agent writes only the sentence; Limen adds the time, the Pi session id and the tags, and never rewrites a line.
 */
export async function complainCommand(args: readonly string[], cwd: string): Promise<void> {
	const sentences = args.map((arg) => arg.replace(/\s+/g, " ").trim());
	if (!sentences.length || sentences.some((sentence) => !sentence)) {
		throw new Error('complain requires one sentence per complaint: limen complain "what is bad and why"');
	}
	const session = process.env.PI_SESSION_ID?.trim() ?? "";
	if (!SESSION_ID.test(session)) {
		throw new Error("complain requires PI_SESSION_ID; run it from the bash tool of a Pi session");
	}
	const root = writerPlant(cwd);
	const path = join(root, COMPLAINTS);
	const head = `- ${localMinute(new Date())} · session ${session} · #limen #${basename(root).replace(/[^\w.-]/g, "-")} · `;
	appendLines(path, sentences.map((sentence) => `${head}${sentence}\n`).join(""));
	console.log(`appended ${sentences.length} line${sentences.length === 1 ? "" : "s"} to ${path}`);
}

/**
 * The plant a log line goes to: the checkout the command runs in names it (a job folder names its plant), so a job of
 * one plant that writes in another plant's checkout writes there. Outside every checkout, the job's own plant.
 */
export function writerPlant(cwd: string): string {
	const context = process.env.LIMEN_CONTEXT_ROOT;
	if (context && !isGitRepository(cwd) && !workspaceRoot(cwd)) {
		return context;
	}
	const root = limenRoot(cwd);
	return jobFolderPlant(root, registeredProjects()) ?? root;
}

/** `2026-11-15 19:31 Europe/Warsaw`: the seat's local time to the minute, and its zone. */
export function localMinute(at: Date): string {
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(at);
	const part = (type: string) => parts.find((each) => each.type === type)?.value ?? "";
	return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} ${zone}`;
}

/**
 * Parallel writers stay whole: a new file gets its title by an atomic `link`, so a second first writer can neither add
 * a second title nor overwrite a line, and all lines of one call go in one `O_APPEND` write.
 */
function appendLines(path: string, text: string): void {
	if (!existsSync(path)) {
		mkdirSync(dirname(path), { recursive: true });
		const draft = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}`);
		writeFileSync(draft, TITLE, { flag: "wx" });
		try {
			linkSync(draft, path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
		} finally {
			rmSync(draft, { force: true });
		}
	}
	const file = openSync(path, "a+");
	try {
		// A file edited by hand may lack its last line break; a line never joins the line before it.
		const size = fstatSync(file).size;
		const last = Buffer.alloc(1);
		const joined = size > 0 && readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
		const data = Buffer.from(`${joined ? "\n" : ""}${text}`);
		if (writeSync(file, data) !== data.length) {
			throw new Error(`complain wrote part of its lines to ${path}`);
		}
	} finally {
		closeSync(file);
	}
}
