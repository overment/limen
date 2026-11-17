import {
	appendFileSync,
	existsSync,
	type FSWatcher,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { noteSteer } from "../src/job/task-note.ts";

type Context = { isIdle(): boolean; hasPendingMessages(): boolean };
type Message = { readonly role?: string; readonly content?: unknown };
type PiApi = {
	on(
		event: "session_start" | "session_shutdown" | "before_agent_start" | "message_end",
		handler: (event: { readonly message?: Message } | undefined, context: Context) => void,
	): void;
	sendUserMessage(content: string, options?: { readonly deliverAs: "steer" }): void;
};

const CLAIM_STALE_MS = 30_000;
// Pi reports a refused sendUserMessage only to its own error listeners. A sent steer that the session did not take,
// while Pi is idle with nothing queued for this long, was refused: a run that starts counts as busy at once.
const REFUSED_MS = 5_000;

export default function limenSteering(pi: PiApi): void {
	let watcher: FSWatcher | undefined;
	let sweepTimer: NodeJS.Timeout | undefined;
	let changeTimer: NodeJS.Timeout | undefined;
	let jobDir: string | undefined;
	let context: Context | undefined;
	let ran = false;
	// Steers handed to Pi and not yet in the session, by inbox name, in send order.
	const sent = new Map<string, { readonly text: string; readonly at: number }>();
	const stop = () => {
		watcher?.close();
		watcher = undefined;
		if (sweepTimer) {
			clearInterval(sweepTimer);
		}
		sweepTimer = undefined;
		if (changeTimer) {
			clearTimeout(changeTimer);
		}
		changeTimer = undefined;
		if (jobDir && readText(join(jobDir, "steer", "ready")) === String(process.pid)) {
			rmSync(join(jobDir, "steer", "ready"), { force: true });
		}
		jobDir = undefined;
		sent.clear();
	};
	const sweep = () => {
		// Before the first run an idle send would start a run ahead of the task prompt, and Pi would refuse that prompt.
		if (!jobDir || !context || (!ran && context.isIdle())) {
			return;
		}
		try {
			for (const [name, steer] of sent) {
				if (context.isIdle() && !context.hasPendingMessages() && Date.now() - steer.at > REFUSED_MS) {
					sent.delete(name);
					rmSync(join(jobDir, "steer", "claims", name), { recursive: true, force: true });
					log(jobDir, `steer ${name} refused; sending again`);
				}
			}
			for (const name of pendingNames(jobDir)) {
				if (!sent.has(name) && !deliver(pi, jobDir, name, sent)) {
					break;
				}
			}
		} catch {
			// Delivery is advisory; inbox files remain until a later sweep.
		}
	};
	const scheduleSweep = () => {
		if (!jobDir || changeTimer) {
			return;
		}
		changeTimer = setTimeout(() => {
			changeTimer = undefined;
			sweep();
		}, 50);
		changeTimer.unref();
	};
	pi.on("session_start", (_event, ctx) => {
		if (process.env.LIMEN_JOB !== "1") {
			return;
		}
		stop();
		context = ctx;
		const job = openJob();
		if (!job) {
			return;
		}
		jobDir = job;
		try {
			watcher = watch(join(job, "steer"), { recursive: true }, scheduleSweep);
			watcher.unref();
			watcher.on("error", () => {
				watcher?.close();
				watcher = undefined;
			});
		} catch {
			// Polling still delivers.
		}
		sweepTimer = setInterval(sweep, 500);
		sweepTimer.unref();
		sweep();
	});
	pi.on("before_agent_start", () => {
		ran = true;
		scheduleSweep();
	});
	// The one proof that a steer is in the conversation: Pi ends the user message that carries its text.
	pi.on("message_end", (event) => {
		if (!jobDir || event?.message?.role !== "user") {
			return;
		}
		const text = messageText(event.message.content);
		const name = [...sent].find(([, steer]) => steer.text === text)?.[0];
		if (name) {
			sent.delete(name);
			delivered(jobDir, name);
		}
	});
	pi.on("session_shutdown", stop);
}

/** The job's steer folder, with `ready` naming this process: `limen steer` refuses a steer no live session reads. */
function openJob(): string | undefined {
	const root = process.env.LIMEN_CONTEXT_ROOT;
	const id = process.env.LIMEN_JOB_ID;
	const job = root && id ? join(root, ".limen", "jobs", id) : "";
	if (!job || !existsSync(job)) {
		return undefined;
	}
	try {
		mkdirSync(join(job, "steer", "inbox"), { recursive: true });
		mkdirSync(join(job, "steer", "delivered"), { recursive: true });
		writeFileSync(join(job, "steer", "ready"), `${process.pid}\n`);
		return job;
	} catch {
		return undefined;
	}
}

function deliver(pi: PiApi, job: string, name: string, sent: Map<string, { text: string; at: number }>): boolean {
	const inbox = join(job, "steer", "inbox", name);
	const claim = join(job, "steer", "claims", name);
	const delivered = join(job, "steer", "delivered", name);
	mkdirSync(join(job, "steer", "claims"), { recursive: true });
	mkdirSync(join(job, "steer", "delivered"), { recursive: true });
	recoverClaim(claim, delivered);
	if (existsSync(delivered)) {
		rmSync(inbox, { force: true });
		return true;
	}
	const text = readText(inbox);
	if (!text) {
		return false;
	}
	try {
		mkdirSync(claim);
		writeFileSync(join(claim, "owner"), `${process.pid}\n${new Date().toISOString()}\n`);
		writeFileSync(join(claim, "text"), `${text}\n`);
	} catch {
		return false;
	}
	const message = `${text}\n\n${noteSteer(job)}`;
	sent.set(name, { text: message, at: Date.now() });
	try {
		pi.sendUserMessage(message, { deliverAs: "steer" });
		return true;
	} catch {
		sent.delete(name);
		rmSync(claim, { recursive: true, force: true });
		return false;
	}
}

function delivered(job: string, name: string): void {
	try {
		renameSync(join(job, "steer", "claims", name), join(job, "steer", "delivered", name));
		rmSync(join(job, "steer", "inbox", name), { force: true });
		log(job, `steered: ${preview(readText(join(job, "steer", "delivered", name, "text")))}`);
	} catch {
		// The claim went away; the steer is in the session all the same.
	}
}

function log(job: string, line: string): void {
	appendFileSync(join(job, "log"), `[limen ${new Date().toISOString()}] ${line}\n`);
}

function messageText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	return Array.isArray(content)
		? content.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n")
		: "";
}

function pendingNames(job: string): string[] {
	try {
		return readdirSync(join(job, "steer", "inbox"))
			.filter((name) => /^\d+$/.test(name))
			.sort((left, right) => Number(left) - Number(right));
	} catch {
		return [];
	}
}

/** A claim this hook did not send is another session's: after a while it is dead, so its steer goes again. */
function recoverClaim(claim: string, delivered: string): void {
	try {
		if (!existsSync(claim)) {
			return;
		}
		const age = Date.now() - statSync(claim).mtimeMs;
		if (age < CLAIM_STALE_MS) {
			return;
		}
		// Hooks before F969 wrote `accepted` once Pi's call returned and counted that as delivered.
		if (existsSync(join(claim, "accepted"))) {
			if (!existsSync(delivered)) {
				renameSync(claim, delivered);
			} else {
				rmSync(claim, { recursive: true, force: true });
			}
			return;
		}
		rmSync(claim, { recursive: true, force: true });
	} catch {
		// Another sweep recovered it first.
	}
}

function readText(path: string): string {
	if (!existsSync(path)) {
		return "";
	}
	return readFileSync(path, "utf8").trim();
}

function preview(text: string): string {
	const line = text.split("\n")[0] ?? "";
	return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}
