import { appendFileSync, existsSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { branchHolds } from "../project/git.ts";
import { readOptional } from "../project/inherit.ts";
import { type Gap, NOT_NAMED, type Run, sessionRuns, unproven, wroteFile } from "./session-commands.ts";

// The agent writes the note in its job folder; the project may keep reminders beside its other Limen guidance.
// Limen copies, logs and shows both, and never parses them. Adam approved the wording below as written (F950).
// Limen reads only the "Note check" of the final message, and records its open items in `open-checks`.
const NOTE = "note.md";
const FIRST = "note.first.md";
const TASK = "task.md";
const OPEN = "open-checks";
const REMINDERS = ".agents/limen/reminders.md";
export const COMPLAINTS = "spec/complain.md";
// One "Note check" line: `<check>: <mark>`, then the evidence or the gap. Proven and followed close an item.
const MARKED = /^(.+?):\s*(not proven|proven|changed|dropped|followed|broken)\b[\s.,;:]*(.*)$/i;
const SHOWN = 10;
// A `:line`, `:line-line` or `#anchor` after a cited file names a place in it.
const LOCATION = /(?::\d+)+(?:-\d+)?$|#.*$/;
// A path whose first folder is a short name of the worker's own (`EV/x.log`) or an elision (`…/x.log`); group 1 is the
// part after it. `.`, `..` and `~` are real places, not short names.
const SHORTENED = /^(?!\.{1,2}\/|~\/)[^\s/]+\/(\S+)$/;
const FORMAT = [
	"Write a plan, not a task copy or a result log. Use plain technical English. Aim for six lines in three parts:",
	'- Done means: two to four end checks. Each line states what must be true, then "Shown by:" and the command or ' +
		"observation that would prove it.",
	"- Easy to miss: the one task rule that the quickest way to finish could skip or break. Quote it. " +
		'Add "Shown by:" and how to check that it was followed.',
	"- Not proven yet: short names of the end checks and the easy-to-miss rule that lack evidence. Name each one.",
	"Keep exact commands, limits, paths, and counts when they define acceptance. " +
		"Reference a longer acceptance list by its location and item count; do not copy it or omit its checks.",
	"Each check starts unproven. Remove its name from Not proven yet only after you see evidence that it holds. " +
		'Add "Seen: <evidence location>" to that check. Give a pointer, not results. A pointer alone is not proof. ' +
		"The easy-to-miss rule needs its own evidence.",
	"At the end, proof is a file, or a command from one bash call that exited 0 and joined its commands only with &&; " +
		"save each long check to a log file when you run it. Each proven line names its own evidence in backticks " +
		'as a full path or a command: no short folder name, no "…", no "the logs above".',
	'Keep each check in the note after it is proven. Write "Not proven yet: none" only when every check and the rule ' +
		"have evidence. Unknown stays unproven. Do not add context, steps, assumptions, or test totals.",
].join("\n");

/** Added once, to the first prompt of each job, a continued one too. */
export function noteStart(jobDir: string): string {
	const reminders = projectReminders(jobDir);
	return [
		`[limen] Before other work, read ${join(jobDir, NOTE)}, or write it if there is none.`,
		FORMAT,
		"Read an existing note against this task. Keep restrictions that still apply. " +
			"Replace past results with the end checks or limits they reveal. " +
			"Reuse earlier evidence only after you inspect it and confirm that it still applies; " +
			"do not rerun a check just because this is a continued job.",
		...(reminders
			? [
					`Project reminders (${reminders.path}):`,
					reminders.text,
					"Follow each binding reminder. Do not copy them into the note.",
				]
			: []),
	].join("\n");
}

/** Added to each steer message. */
export function noteSteer(jobDir: string): string {
	return [
		"[limen] If this steer changes an end check or the easy-to-miss rule, keep the old line and append " +
			`"Changed: <new requirement>. Reason: <what changed it>" under it in ${join(jobDir, NOTE)}. ` +
			"The new requirement now applies. Put affected checks back in Not proven yet and remove stale Seen pointers. " +
			"Add any new obligation as unproven. Leave an unrelated note unchanged.",
		...(projectReminders(jobDir)
			? [
					"If a reminder changes, record the changed requirement by reference in the note. Do not edit the reminders file.",
				]
			: []),
	].join("\n");
}

/** Sent once, before the finish: the note now, the note at the start, and the project reminders. */
export function noteCheck(jobDir: string, finishTool: boolean): string {
	const now = readOptional(join(jobDir, NOTE))?.trim();
	const first = readOptional(join(jobDir, FIRST))?.trim();
	const reminders = projectReminders(jobDir);
	return [
		...(now
			? ["[limen] Your note now:", now]
			: [
					`[limen] No note exists in ${join(jobDir, NOTE)}. Read ${join(jobDir, TASK)} and reconstruct the end checks ` +
						"and the easy-to-miss rule. Do not assume they are proven.",
				]),
		...(now && first && first !== now ? ["Your note at the start:", first] : []),
		...(reminders ? ["Project reminders:", reminders.text] : []),
		"Compare the note with the task and later instructions. " +
			'Under the heading "Note check" in your final message, give one line per end check: ' +
			'"- <check>: <mark>. <evidence or gap>". The mark is proven, not proven, changed, or dropped. ' +
			"Proven names its evidence in backticks: a file, a commit of this job's branch, or a command from one bash " +
			"call in this session that exited 0 and joined its commands only with &&. A command before a | does not count, " +
			"and a call with ;, ||, a line break, if, ! or exit proves nothing; name a saved log file instead. " +
			"Not proven needs what is missing. Changed or dropped needs the instruction that changed its scope. " +
			"Give one line per item in a referenced acceptance list. " +
			"Account for any obligation missing from the current note. " +
			"Limen sends each line marked not proven, changed, dropped, or broken to the coordinator, " +
			"and the job ends as done with open checks. " +
			"A proven line counts as not proven when Limen finds no proof that its command ran and no such file.",
		"Give the easy-to-miss rule its own line: followed, broken, or not proven, with evidence or the gap. " +
			"Passing the end checks does not prove that the rule was followed. " +
			"Read Not proven yet; none of its entries can be marked proven without evidence.",
		...(reminders
			? ["Report each binding project reminder as followed, broken, or not proven, with evidence or the gap."]
			: []),
		"Do not repeat a run-once check or run a forbidden check to clear the note. " +
			"Report any remaining gap without claiming completion.",
		complaintStep(resolve(jobDir, "..", "..", ".."), "Do not mention this step in your final message."),
		// Only `finish` records done; a run that exits without it fails as ended without finish.
		`Then call finish${finishTool ? " again" : ""}. Its handoff is that whole final message, with the "Note check".`,
	].join("\n");
}

/**
 * The step before an agent ends (F963): one per job inside the note check, and one per coordinator wake run that leaves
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

/** Keeps the first version of the note as `note.first.md` and logs each change. Returns the text it saw last. */
export function recordNote(jobDir: string, seen: string | undefined): string | undefined {
	const now = readOptional(join(jobDir, NOTE));
	if (now === undefined || now === seen) {
		return seen;
	}
	if (!existsSync(join(jobDir, FIRST))) {
		writeFileSync(join(jobDir, FIRST), now);
	}
	appendFileSync(join(jobDir, "log"), `[limen ${new Date().toISOString()}] note changed\n`);
	return now;
}

/**
 * The open items of the final "Note check", for `open-checks`: each line marked not proven, changed, dropped, or
 * broken, and each proven line whose evidence Limen cannot find. The note and the reminders share these lines.
 * A check that was sent and not answered is one item.
 */
export function noteCheckOpen(jobDir: string): string[] {
	const lines = noteCheckSection(readOptional(join(jobDir, "result")) ?? "");
	if (!lines) {
		const sent = (readOptional(join(jobDir, "log")) ?? "").includes("] note check sent\n");
		return sent ? ["Note check: missing from the final message"] : [];
	}
	const items = markedItems(lines);
	if (!items.length) {
		return ['Note check: no line reads "<check>: <mark>"'];
	}
	// The transcripts are read once, and only when a proven line needs them.
	let runs: Run[] | undefined;
	let evidence: string[] | undefined;
	const worktree = readOptional(join(jobDir, "worktree"))?.trim();
	const branch = readOptional(join(jobDir, "branch"))?.trim();
	const plant = resolve(jobDir, "..", "..", "..");
	const seen: Seen = {
		unproven: (name) => {
			runs ??= sessionRuns(jobDir);
			return unproven(runs, name);
		},
		written: (name) => {
			runs ??= sessionRuns(jobDir);
			return wroteFile(runs, name.replace(LOCATION, ""));
		},
		committed: (name) =>
			Boolean(worktree && branch && /^[0-9a-f]{7,64}$/i.test(name) && branchHolds(worktree, branch, name)),
		ending: (tail) => {
			evidence ??= evidenceFiles([
				...(worktree ? [join(worktree, "tmp", "evidence")] : []),
				join(plant, "tmp", "evidence"),
				jobDir,
			]);
			return evidence.filter((file) => file.endsWith(`/${tail}`)).length;
		},
		// The worktree's `tmp/evidence` is the evidence folder a job keeps (in a plant, a link out of the worktree).
		roots: [...(worktree ? [worktree, join(worktree, "tmp", "evidence")] : []), jobDir, plant],
	};
	return items.flatMap((item) => openItem(item, seen)).map((line) => clip(line, 240));
}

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

type Marked = { readonly name: string; readonly mark: string; readonly said: string; evidence: string };
type Seen = {
	readonly unproven: (name: string) => Gap | undefined;
	/** A passed bash call of the session wrote this file by redirection. */
	readonly written: (name: string) => boolean;
	/** A full or short commit id that the job's branch holds. */
	readonly committed: (name: string) => boolean;
	/** How many files in the evidence folders and the job record end with `/<tail>`. */
	readonly ending: (tail: string) => number;
	readonly roots: readonly string[];
};

/** The lines under the first "Note check" heading, up to the next Markdown heading; undefined without one. */
function noteCheckSection(result: string): string[] | undefined {
	const lines = result.split("\n");
	const start = lines.findIndex((line) => /^\s*(?:#{1,6}\s+)?[*_]*note check\b.{0,40}$/i.test(line));
	if (start === -1) {
		return;
	}
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^#{1,6}\s/.test(line));
	return end === -1 ? rest : rest.slice(0, end);
}

/** Each `<check>: <mark>` line, with the indented lines right under it as more evidence. */
function markedItems(lines: readonly string[]): Marked[] {
	const items: Marked[] = [];
	let current: Marked | undefined;
	for (const line of lines) {
		const bare = line
			.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
			.replace(/\*\*|__/g, "")
			.trim();
		const match = MARKED.exec(bare);
		if (match) {
			const said = (match[3] ?? "").trim();
			current = { name: (match[1] ?? "").trim(), mark: (match[2] ?? "").toLowerCase(), said, evidence: said };
			items.push(current);
		} else if (current && /^\s+\S/.test(line)) {
			current.evidence += `\n${line}`;
		} else {
			current = undefined;
		}
	}
	return items;
}

function openItem(item: Marked, seen: Seen): string[] {
	if (item.mark === "followed") {
		return [];
	}
	if (item.mark !== "proven") {
		return [`${item.name}: ${item.mark}${item.said ? `. ${item.said}` : ""}`];
	}
	const why = missingEvidence(item.evidence, seen);
	return why ? [`${item.name}: not proven. Limen: ${why}`] : [];
}

/**
 * Empty when one backticked name is a command the session surely ran, a file that exists, a file that a passed bash
 * call wrote by redirection, a commit of the job's branch, or a shortened path that names exactly one file in the
 * evidence folders. Otherwise why not: for the first name that a bash call names as a command, else for the first
 * shortened path, else for the first name.
 */
function missingEvidence(evidence: string, seen: Seen): string {
	const named = [...evidence.matchAll(/`([^`\n]+)`/g)]
		.map((match) => (match[1] ?? "").trim())
		.filter((name) => /[a-z0-9]/i.test(name));
	if (!named.length) {
		return "it names no command or file in backticks";
	}
	const gaps: Gap[] = [];
	let shortened = "";
	for (const name of named) {
		if (fileExists(name, seen.roots) || seen.written(name) || seen.committed(name)) {
			return "";
		}
		const tail = SHORTENED.exec(name.replace(LOCATION, ""))?.[1];
		const matches = tail ? seen.ending(tail) : 0;
		const gap = matches === 1 ? undefined : seen.unproven(name);
		if (!gap) {
			return "";
		}
		gaps.push(gap);
		if (tail && !shortened) {
			const found = matches ? `${matches} files` : "no file";
			shortened = `\`${clip(name, 60)}\` matches ${found} in the evidence folders; name its full path`;
		}
	}
	const gap = gaps.find(({ why }) => why !== NOT_NAMED);
	if (!gap && shortened) {
		return shortened;
	}
	const shown = gap ?? gaps[0];
	return `no proof that \`${clip(shown?.command ?? "", 60)}\` ran (${shown?.why ?? NOT_NAMED}), and no such file`;
}

/** A path as written, or relative to one of `roots`; a `:line` or `#anchor` suffix is ignored. */
function fileExists(name: string, roots: readonly string[]): boolean {
	const path = name.replace(/^~(?=\/)/, homedir()).replace(LOCATION, "");
	return (isAbsolute(path) ? [path] : roots.map((root) => resolve(root, path))).some((each) => existsSync(each));
}

/** The files under `roots`, each root once, as absolute paths; a missing root holds none. */
function evidenceFiles(roots: readonly string[]): string[] {
	const real = new Set(roots.flatMap((root) => (existsSync(root) ? [realpathSync(root)] : [])));
	return [...real].flatMap((root) =>
		readdirSync(root, { recursive: true, encoding: "utf8" })
			.map((name) => join(root, name))
			.filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile()),
	);
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A job folder is `<root>/.limen/jobs/<id>`; the reminders belong to that root. Absent or empty means none. */
function projectReminders(jobDir: string): { readonly path: string; readonly text: string } | undefined {
	const path = join(resolve(jobDir, "..", "..", ".."), REMINDERS);
	const text = readOptional(path)?.trim();
	return text ? { path, text } : undefined;
}
