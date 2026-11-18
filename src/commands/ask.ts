import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { liveCoordinators } from "../integrations/coordinator-signal.ts";
import { promptPane } from "../integrations/coordinator-wake.ts";
import { herdrBinary } from "../integrations/herdr.ts";
import { SESSION_ID } from "../job/job.ts";
import { readTickets } from "../picture/tickets.ts";
import { isGitRepository, workspaceRoot } from "../project/git.ts";
import { setOwnerAsk } from "../project/lanes.ts";
import { registeredProjects, withSeatLock } from "../project/seat.ts";
import { localMinute, writerPlant } from "./complain.ts";
import { parseFlags } from "./flags.ts";

const ASKS = "spec/asks.md";
const TITLE = "# Questions for the owner";
const QUESTION = /^- (\d{4}-\d\d-\d\d \d\d:\d\d \S+) · session (\S+) · plant \S+ · (.+)$/;
const ANSWERED = /^ {2}- answered /;
// Who asked a ticket's question is runtime state beside the plant's jobs, not a ticket field: the session goes away.
const ASKERS = ".limen/asks";
const PING_MS = 20_000;
const HELP = `usage:
  limen ask "question" [--ticket FNNN]  # one open question for the owner, from this Pi session
  limen asks                            # every open question of every plant on this seat, oldest first
  limen answer <id> "answer"            # record the answer and tell the asking session when it lives`;

type Asker = { readonly root: string; readonly session: string };
type Question = { readonly id: string; at: string; readonly text: string; readonly askers: Asker[] };

/**
 * `limen ask "question" [--ticket FNNN]` (F972): with a ticket the question is the ticket's `needs-adam` ask; without
 * one it is one line in the plant's `spec/asks.md` with the time, the Pi session and the plant. Limen keeps the session,
 * so `limen answer` can tell it.
 */
export async function askCommand(args: readonly string[], cwd: string): Promise<void> {
	const help = () => HELP;
	const { values, positionals } = parseFlags(args, { ticket: { type: "string" } } as const, {
		unknown: help,
		missing: help,
		repeated: help,
		endOfFlags: false,
	});
	const text = oneLine(positionals.join(" "));
	const code = values.ticket?.toUpperCase();
	if (positionals.length !== 1 || !text || (code !== undefined && !/^F\d+$/.test(code))) {
		throw new Error(HELP);
	}
	const session = process.env.PI_SESSION_ID?.trim() ?? "";
	if (!SESSION_ID.test(session)) {
		throw new Error("ask requires PI_SESSION_ID; run it from the bash tool of a Pi session");
	}
	const root = writerPlant(cwd);
	if (code) {
		const set = await setOwnerAsk(root, code, { ask: text });
		mkdirSync(join(root, ASKERS), { recursive: true });
		writeFileSync(join(root, ASKERS, code), `${session}\n${text}\n`);
		console.log(
			[`asked ${code} in ${set.ticket.path}${set.commit ? ` (${set.commit})` : ""}`, ...set.uncommitted].join("\n"),
		);
		return;
	}
	const plant = basename(root).replace(/[^\w.-]/g, "-");
	editAsks(root, (lines) => lines.push(`- ${localMinute(new Date())} · session ${session} · plant ${plant} · ${text}`));
	console.log(`asked ${lineId(text)} in ${join(root, ASKS)}`);
}

/** `limen asks`: one line per open question, the same words once, oldest first; then the count. */
export async function asksCommand(args: readonly string[], cwd: string): Promise<void> {
	if (args.length) {
		throw new Error(HELP);
	}
	const roots = seatPlants(cwd);
	const questions = await openQuestions(roots);
	for (const question of questions) {
		const plants = [...new Set(question.askers.map((asker) => basename(asker.root)))].join(", ");
		const times = question.askers.length > 1 ? ` (asked ${question.askers.length} times)` : "";
		console.log(`${question.id} · ${question.at} · ${plants} · ${question.text}${times}`);
	}
	const count = `${questions.length || "no"} open question${questions.length === 1 ? "" : "s"}`;
	console.log(
		`${count} in the ${roots.length} plant${roots.length === 1 ? "" : "s"} of this seat; limen answer <id> "answer"`,
	);
}

/** `limen answer <id> "answer"`: the ask goes from the list, the answer stays beside it, each live asker hears it. */
export async function answerCommand(args: readonly string[], cwd: string): Promise<void> {
	const [raw = "", ...words] = args;
	const id = /^f\d+$/i.test(raw) ? raw.toUpperCase() : raw.toLowerCase();
	const text = oneLine(words.join(" "));
	if (!/^(F\d+|q[0-9a-f]{6})$/.test(id) || !text) {
		throw new Error(HELP);
	}
	const here = isGitRepository(cwd) || workspaceRoot(cwd) ? writerPlant(cwd) : undefined;
	const found = (await openQuestions(seatPlants(cwd))).filter((question) => question.id === id);
	// Plants outside one series can reuse an F number; the plant this runs in decides.
	const hits = found.length > 1 ? found.filter((question) => question.askers.some((a) => a.root === here)) : found;
	const [question] = hits;
	if (!question || hits.length > 1) {
		const where = found.flatMap((each) => each.askers.map((asker) => asker.root)).join(", ");
		throw new Error(
			`no open question ${id}${where ? ` in one plant; run this in one of ${where}` : "; limen asks lists them"}`,
		);
	}
	const at = localMinute(new Date());
	const message = `Limen: the owner answered your question ${id} ("${question.text}"): ${text}`;
	for (const root of new Set(question.askers.map((asker) => asker.root))) {
		const sessions = id.startsWith("F") ? await answerTicket(root, id, text, at) : answerLines(root, id, text, at);
		for (const session of sessions) {
			console.log(await tell(root, session, id, message));
		}
	}
}

/** The open questions of these plants: each planned or active ticket's ask, and each `spec/asks.md` line without an answer. */
export async function openQuestions(roots: readonly string[]): Promise<Question[]> {
	const found = new Map<string, Question>();
	for (const root of roots) {
		for (const ticket of (await readTickets(root)).tickets) {
			if (ticket.needsAdam && (ticket.lane === "planned" || ticket.lane === "active")) {
				const [session = "", asked] = read(join(root, ASKERS, ticket.code)).split("\n");
				const askers = [{ root, session: asked === ticket.needsAdam.ask ? session : "" }];
				found.set(`${root} ${ticket.code}`, {
					id: ticket.code,
					at: ticket.needsAdam.on,
					text: ticket.needsAdam.ask,
					askers,
				});
			}
		}
		for (const line of openLines(read(join(root, ASKS)).split("\n"))) {
			const seen = found.get(line.id);
			if (!seen) {
				found.set(line.id, { id: line.id, at: line.at, text: line.text, askers: [{ root, session: line.session }] });
				continue;
			}
			seen.askers.push({ root, session: line.session });
			seen.at = line.at < seen.at ? line.at : seen.at;
		}
	}
	// A ticket's ask has a date and no time, so it sorts before the lines of its day.
	return [...found.values()].sort((a, b) => a.at.localeCompare(b.at));
}

async function answerTicket(root: string, code: string, text: string, at: string): Promise<string[]> {
	const [session = "", asked] = read(join(root, ASKERS, code)).split("\n");
	const done = await setOwnerAsk(root, code, { answer: text, at });
	rmSync(join(root, ASKERS, code), { force: true });
	console.log(
		[`answered ${code} in ${done.ticket.path}${done.commit ? ` (${done.commit})` : ""}`, ...done.uncommitted].join(
			"\n",
		),
	);
	return [asked === done.ticket.needsAdam?.ask ? session : ""];
}

/** Each open line with these words gets its answer line under it; returns the sessions that asked. */
function answerLines(root: string, id: string, text: string, at: string): string[] {
	const open = editAsks(root, (lines) => {
		const asked = openLines(lines).filter((line) => line.id === id);
		// From the last line up, so each insert leaves the indexes above it true.
		for (const line of [...asked].reverse()) {
			lines.splice(line.index + 1, 0, `  - answered ${at}: ${text}`);
		}
		return asked;
	});
	console.log(`answered ${id} in ${join(root, ASKS)} (${open.length} line${open.length === 1 ? "" : "s"})`);
	return [...new Set(open.map((line) => line.session))];
}

/** One line to the asking session through its live coordinator pane, the route `limen rule` pings. */
async function tell(root: string, session: string, id: string, message: string): Promise<string> {
	const live = session ? (await liveCoordinators(root)).find((each) => each.session === session) : undefined;
	if (!live) {
		return session ? `session ${session} is not live; it is not told` : "no asking session is known; nobody is told";
	}
	const herdr = herdrBinary();
	if (!herdr) {
		return `no Herdr binary on PATH; session ${session} is not told`;
	}
	const receipt = join(root, ASKERS, "told", `${id}.${session}.${Date.now()}`);
	mkdirSync(dirname(receipt), { recursive: true });
	let outcome = "not sent";
	await promptPane(herdr, live.pane, message, Date.now() + PING_MS, receipt, async (line) => {
		outcome = line;
	});
	return `session ${session}: ${outcome}`;
}

function openLines(lines: readonly string[]) {
	return lines.flatMap((line, index) => {
		const [, at = "", session = "", text = ""] = QUESTION.exec(line) ?? [];
		return text && !ANSWERED.test(lines[index + 1] ?? "") ? [{ index, at, session, text, id: lineId(text) }] : [];
	});
}

/** A line's id comes from its words alone, so the same question from two sessions is one id. */
function lineId(text: string): string {
	return `q${createHash("sha256").update(oneLine(text).toLowerCase()).digest("hex").slice(0, 6)}`;
}

/** Each change runs under the file's seat lock and lands by rename: no two writers lose a line, no reader sees half. */
function editAsks<T>(root: string, edit: (lines: string[]) => T): T {
	const path = join(root, ASKS);
	return withSeatLock(path, () => {
		const lines = (existsSync(path) ? readFileSync(path, "utf8") : TITLE).trimEnd().split("\n");
		const result = edit(lines);
		const draft = `${path}.${process.pid}.tmp`;
		writeFileSync(draft, `${lines.join("\n")}\n`);
		renameSync(draft, path);
		return result;
	});
}

/** This plant, when the command runs in one or in a job folder of one, and every plant registered on the seat. */
function seatPlants(cwd: string): string[] {
	const here = isGitRepository(cwd) || workspaceRoot(cwd) ? [writerPlant(cwd)] : [];
	return [...new Set([...here, ...registeredProjects()])];
}

function oneLine(text: string): string {
	return text.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

function read(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}
