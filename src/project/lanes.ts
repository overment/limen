import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { readTickets, type TicketRecord } from "../picture/tickets.ts";
import { commitPaths, dirtyPaths, hasCommit, headCommit, headReaches, isGitRepository, trackedPaths } from "./git.ts";
import { ARCHIVE, type ArchiveRow, archiveRows } from "./series.ts";

/** PROVEN names this many landed features; every month folder keeps a count line below them. */
const PROVEN_SHOWN = 10;
const BOARD = "spec/build.md";
const GENERATED = (lane: string) =>
	`<!-- Generated from spec/features/${lane}/ by limen land, limen ticket done and limen board --write. Edit the tickets, not these lines. -->`;

/** One line per active ticket, newest number first, with an open owner ask or known problem from its front matter. */
export function nowLines(tickets: readonly TicketRecord[]): string[] {
	return tickets
		.filter((ticket) => ticket.lane === "active")
		.sort((a, b) => number(b) - number(a))
		.map((ticket) => {
			const ask = ticket.needsAdam ? `; needs Adam since ${ticket.needsAdam.on}: ${ticket.needsAdam.ask}` : "";
			const wrong = ticket.wrong ? `; wrong since ${ticket.wrong.on}: ${ticket.wrong.problem}` : "";
			return `- \`${folder(ticket)}\` (🟠 ACTIVE): ${ticket.title}${ask}${wrong}`;
		});
}

/**
 * The last landed features by `landed` date (month folder when it has none), then one count line per month. Archived
 * done tickets count by their close month, and a month's line names the register when it holds some of them.
 */
export function provenLines(tickets: readonly TicketRecord[], archived: readonly ArchiveRow[]): string[] {
	const present = new Set(tickets.map((ticket) => ticket.code));
	const done = [
		...tickets
			.filter((ticket) => ticket.lane === "done")
			.map((ticket) => ({
				month: ticket.path.split("/")[3] ?? "",
				date: ticket.landed,
				number: number(ticket),
				line: `- \`${folder(ticket)}\` (🟢 PROVEN): ${ticket.title}${ticket.landed ? `; landed ${ticket.landed}` : ""}`,
				archived: false,
			})),
		...archived
			.filter((row) => row.code && row.lane === "done" && !present.has(row.code))
			.map((row) => ({
				month: row.month,
				date: null,
				number: row.number,
				line: `- \`${basename(row.path)}\` (🟢 PROVEN): ${row.title}`,
				archived: true,
			})),
	].sort((a, b) => (b.date ?? b.month).localeCompare(a.date ?? a.month) || b.number - a.number);
	const months = new Map<string, { count: number; folder: boolean; register: boolean }>();
	for (const { month, archived: register } of done) {
		const seen = months.get(month) ?? { count: 0, folder: false, register: false };
		months.set(month, { count: seen.count + 1, folder: seen.folder || !register, register: seen.register || register });
	}
	return [
		...done.slice(0, PROVEN_SHOWN).map((entry) => entry.line),
		...[...months]
			.sort(([a], [b]) => b.localeCompare(a))
			.map(([month, seen]) => {
				const where = [seen.folder ? `spec/features/done/${month}/` : "", seen.register ? ARCHIVE : ""];
				return `- ${month}: ${seen.count} landed. ${where.filter(Boolean).join(" and ")}`;
			}),
	];
}

/** The board text with NOW and PROVEN rebuilt from the lanes; every other line stays as written. */
export function renderBoard(text: string, tickets: readonly TicketRecord[], archived: readonly ArchiveRow[]): string {
	const now = nowLines(tickets);
	const proven = provenLines(tickets, archived);
	const board = replaceSection(
		text,
		"NOW",
		[GENERATED("active"), ...(now.length ? ["", ...now] : [])],
		["NEXT", "PROVEN"],
	);
	return replaceSection(board, "PROVEN", [GENERATED("done"), ...(proven.length ? ["", ...proven] : [])], []);
}

/** Rewrites NOW and PROVEN in the project's board. A project without a board gets none. Returns whether it changed. */
export async function writeBoard(root: string): Promise<boolean> {
	const path = join(root, BOARD);
	if (!existsSync(path)) {
		return false;
	}
	const text = await readFile(path, "utf8");
	const next = renderBoard(text, (await readTickets(root)).tickets, archiveRows(root));
	if (next === text) {
		return false;
	}
	await writeFile(path, next);
	return true;
}

/**
 * Moves each named active ticket to `done/<month>/` with a `landed` date and rebuilds the board. The moved folders keep
 * their relative links and their proof of the landed commit (`keepLinks`). Whatever Git tracks of the old folders and
 * the board is one commit, `Close FNNN: <reason>`, whatever the planning source: a private plant can still track its
 * tickets. `uncommitted` says, for each path left out, why. A board or ticket another session is editing stops the
 * close before anything moves.
 */
export async function closeTickets(
	root: string,
	codes: readonly string[],
	reason: string,
	today = localDate(),
): Promise<{ readonly moved: readonly string[]; readonly commit?: string; readonly uncommitted: readonly string[] }> {
	const wanted = new Set(codes.map((code) => code.toUpperCase()));
	const tickets = (await readTickets(root)).tickets.filter(
		(ticket) => ticket.lane === "active" && wanted.has(ticket.code.toUpperCase()),
	);
	if (tickets.length === 0) {
		return { moved: [], uncommitted: [] };
	}
	const repository = isGitRepository(root);
	const folders = tickets.map((ticket) => dirname(ticket.path));
	const tracked = repository ? trackedPaths(root, [...folders, BOARD]) : new Set<string>();
	refuseBusy(root, tracked, folders, `limen ticket done ${tickets.map((ticket) => ticket.code).join(" ")}`);
	const why = (path: string) => (repository ? `Git does not track ${path}` : `${root} is not a Git repository`);
	const paths: string[] = [];
	const uncommitted: string[] = [];
	const moved: string[] = [];
	for (const from of folders) {
		const to = `spec/features/done/${today.slice(0, 7)}/${basename(from)}`;
		await mkdir(join(root, dirname(to)), { recursive: true });
		await rename(join(root, from), join(root, to));
		const file = join(root, to, "ticket.md");
		await writeFile(file, withFields(await readFile(file, "utf8"), { landed: today }));
		moved.push(to);
		if (tracked.has(from)) {
			paths.push(from, to);
		} else {
			uncommitted.push(`${to} stays uncommitted: ${why(from)}`);
		}
	}
	await keepLinks(root, folders, moved, repository);
	if (await writeBoard(root)) {
		if (tracked.has(BOARD)) {
			paths.push(BOARD);
		} else {
			uncommitted.push(`${BOARD} stays uncommitted: ${why(BOARD)}`);
		}
	}
	if (!paths.length) {
		return { moved, uncommitted };
	}
	const message = `Close ${tickets.map((ticket) => ticket.code).join(", ")}: ${reason}`;
	return { moved, commit: commitPaths(root, paths, message), uncommitted };
}

/**
 * An inline link target, `](target`, or a reference definition, `[name]: target`; angle brackets stay outside. A fenced
 * block or a code span matches first and leaves no link groups: quoted example text stays as written.
 */
const LINK =
	/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:\n {0,3}\1|$(?![\s\S]))|(`+)(?:(?!\n[ \t]*\n)[\s\S])*?\2(?!`)|(\]\(<?|^ {0,3}\[[^\]\n]+\]:[ \t]*<?)([^\s()<>]+)/gm;
/**
 * The move puts each folder one level deeper. A relative Markdown link in a moved `.md` file that resolved before the
 * move is rewritten to resolve to the same file after it; a link that never resolved stays as written. A `proof.md`
 * that names no commit HEAD reaches gets one line with HEAD, the landed commit, in full: a plant's link check wants one.
 */
async function keepLinks(root: string, from: readonly string[], to: readonly string[], git: boolean): Promise<void> {
	// A link into any folder this close moves follows that folder.
	const moved = (path: string) => {
		const at = from.findIndex((folder) => path === join(root, folder) || path.startsWith(join(root, folder, "/")));
		return at < 0 ? path : join(root, to[at] ?? "", relative(join(root, from[at] ?? ""), path));
	};
	for (const [index, folder] of to.entries()) {
		const names = await readdir(join(root, folder), { recursive: true });
		for (const name of names.filter((each) => each.endsWith(".md"))) {
			const [before, after] = [dirname(join(root, from[index] ?? "", name)), dirname(join(root, folder, name))];
			const text = await readFile(join(root, folder, name), "utf8");
			const next = text.replace(LINK, (link, _fence, _ticks, lead?: string, target = "") => {
				const cut = target.search(/[#?]/);
				const path = cut < 0 ? target : target.slice(0, cut);
				const file = moved(resolve(before, path));
				if (!path || /^([a-z][\w+.-]*:|\/|~)/i.test(path) || resolve(after, path) === file || !existsSync(file)) {
					return link;
				}
				return `${lead}${relative(after, file)}${path.endsWith("/") ? "/" : ""}${cut < 0 ? "" : target.slice(cut)}`;
			});
			if (next !== text) {
				await writeFile(join(root, folder, name), next);
			}
		}
		const proof = join(root, folder, "proof.md");
		const text = git && existsSync(proof) && hasCommit(root) ? await readFile(proof, "utf8") : "";
		if (text && !(text.match(/\b[0-9a-f]{40}\b/g) ?? []).some((commit) => headReaches(root, commit))) {
			await writeFile(proof, `${text.trimEnd()}\n\nLanded in ${headCommit(root)}.\n`);
		}
	}
}

/**
 * Sets a planned or active ticket's owner ask (`needs-adam` with today's `needs-adam-on`), or for an answer removes the
 * ask and keeps the answer in the ticket's Notes. The ticket and the rebuilt board are one commit when Git tracks them.
 */
export async function setOwnerAsk(
	root: string,
	code: string,
	change: { readonly ask: string } | { readonly answer: string; readonly at: string },
	today = localDate(),
): Promise<{ readonly ticket: TicketRecord; readonly commit?: string; readonly uncommitted: readonly string[] }> {
	const ticket = (await readTickets(root)).tickets.find(
		(each) => each.code === code && (each.lane === "planned" || each.lane === "active"),
	);
	if (!ticket || ("answer" in change && !ticket.needsAdam)) {
		throw new Error(`no planned or active ticket ${code}${ticket ? " with an open ask" : ""} in ${root}`);
	}
	const tracked = isGitRepository(root) ? trackedPaths(root, [ticket.path, BOARD]) : new Set<string>();
	refuseBusy(root, tracked, [], `limen ${"ask" in change ? "ask" : "answer"} again`);
	const file = join(root, ticket.path);
	const text = await readFile(file, "utf8");
	if ("ask" in change) {
		await writeFile(file, withFields(text, { "needs-adam": JSON.stringify(change.ask), "needs-adam-on": today }));
	} else {
		const cleared = withFields(text, { "needs-adam": null, "needs-adam-on": null });
		await writeFile(
			file,
			withNote(cleared, `- ${change.at}, the owner answered "${ticket.needsAdam?.ask}": ${change.answer}`),
		);
	}
	await writeBoard(root);
	const paths = [ticket.path, BOARD].filter((path) => tracked.has(path));
	const uncommitted = [ticket.path, BOARD]
		.filter((path) => !tracked.has(path) && existsSync(join(root, path)))
		.map((path) => `${path} stays uncommitted: Git does not track it`);
	if (!paths.length || !dirtyPaths(root).paths.some((path) => paths.includes(path))) {
		return { ticket, uncommitted };
	}
	const message = "ask" in change ? `Ask ${code}: ${change.ask}` : `Answer ${code}: ${change.answer}`;
	return { ticket, commit: commitPaths(root, paths, message), uncommitted };
}

/** Adds one list line at the end of the `## Notes` section, adding the section at the end when there is none. */
function withNote(text: string, line: string): string {
	const lines = text.trimEnd().split("\n");
	const start = lines.findIndex((each) => each.trim() === "## Notes");
	if (start < 0) {
		return `${lines.join("\n")}\n\n## Notes\n\n${line}\n`;
	}
	const next = lines.findIndex((each, index) => index > start && /^#{1,2}\s/.test(each));
	let at = next < 0 ? lines.length : next;
	while (at > start + 1 && !lines[at - 1]?.trim()) {
		at -= 1;
	}
	// A list line straight after a paragraph would join it.
	lines.splice(at, 0, ...(lines[at - 1]?.startsWith("- ") ? [line] : ["", line]));
	return `${lines.join("\n")}\n`;
}

function replaceSection(text: string, heading: string, body: readonly string[], before: readonly string[]): string {
	const lines = text.split("\n");
	const block = [`## ${heading}`, "", ...body, ""];
	const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
	if (start < 0) {
		// A board without the section gets it before the first named neighbour, or at its end.
		const at = lines.findIndex((line) => before.some((name) => line.trim() === `## ${name}`));
		if (at < 0) {
			return `${text.trimEnd()}\n\n${block.join("\n")}`;
		}
		return [...lines.slice(0, at), ...block, ...lines.slice(at)].join("\n");
	}
	const next = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
	const rest = next < 0 ? [] : lines.slice(next);
	return [...lines.slice(0, start), ...block, ...rest].join("\n");
}

/** Sets each field to its value, or removes it for null, adding the front matter when the ticket has none. */
function withFields(text: string, fields: Readonly<Record<string, string | null>>): string {
	const close = text.startsWith("---\n") ? text.indexOf("\n---", 3) : -1;
	const set = Object.entries(fields)
		.flatMap(([key, value]) => (value === null ? [] : [`\n${key}: ${value}`]))
		.join("");
	if (close < 0) {
		return set ? `---${set}\n---\n\n${text}` : text;
	}
	const head = text.slice(0, close).replace(new RegExp(`\\n(?:${Object.keys(fields).join("|")}):.*$`, "gm"), "");
	return `${head}${set}${text.slice(close)}`;
}

/** Tracked paths with uncommitted changes stop a write whose commit would take another session's edit with it. */
function refuseBusy(root: string, tracked: ReadonlySet<string>, folders: readonly string[], retry: string): void {
	const busy = tracked.size
		? dirtyPaths(root).paths.filter(
				(path) => tracked.has(path) || folders.some((from) => tracked.has(from) && path.startsWith(`${from}/`)),
			)
		: [];
	if (busy.length) {
		throw new Error(`uncommitted changes in ${busy.join(", ")}; commit them, then run ${retry}`);
	}
}

function folder(ticket: TicketRecord): string {
	return basename(dirname(ticket.path));
}

function number(ticket: TicketRecord): number {
	return Number(ticket.code.slice(1));
}

function localDate(): string {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}
