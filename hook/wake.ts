import { execFile, spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	type FSWatcher,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { coordinatorSignals, coordinatorStep } from "../src/integrations/coordinator-signal.ts";
import {
	followHighlight,
	HIGHLIGHT_LEGEND,
	herdrBinary,
	highlightOn,
	limenStateLabel,
	limenText,
	saveHighlight,
} from "../src/integrations/herdr.ts";
import { resendQueuedPings } from "../src/integrations/webhook-queue.ts";
import { closedFeatures, closedJobFeatures, derivePulse, isTerminal, type Pulse, SESSION_ID } from "../src/job/job.ts";
import { openChecks } from "../src/job/open-checks.ts";
import {
	loadIndex,
	type RecordDetail,
	type RecordFacts,
	readDetail,
	readFacts,
	readSubscribers,
	recordStamp,
	saveIndex,
} from "../src/job/record-index.ts";
import { noteKind } from "../src/job/view.ts";
import {
	CLAIM_STALE_MS,
	claimDelivery,
	claimMarker,
	completionStopped,
	confirmClaim,
	type DeliveryCallbacks,
	deliveryExists,
	deliveryLeft,
	enrollLegacyRunning,
	fallbackDueAt,
	oldEnoughForFallback,
	recordUnconfirmed,
	recoverClaims,
	refreshClaim,
	routable,
	sessionOwnsJobs,
	subscribed,
	subscribeSession,
} from "../src/job/wake-delivery.ts";
import { advisoryWake, completionWake } from "../src/job/wake-text.ts";
import { unlandedBranches } from "../src/project/git.ts";
import { registeredProjects, registerProject } from "../src/project/seat.ts";
import {
	HOSTED_UNCERTAINTY_MS,
	hostedUncertaintyText,
	readHostedUncertainty,
} from "../src/runtime/hosted-uncertainty.ts";
import { ownerAlive, reapDeadJobs } from "../src/runtime/reap.ts";

type Context = {
	readonly cwd: string;
	isIdle(): boolean;
	readonly sessionManager: { getSessionId(): string };
	readonly ui: {
		notify(message: string, level: "info"): void;
		setStatus(key: string, value: string | undefined): void;
	};
};
type SettleEvent = { readonly outcome?: string; readonly entries?: readonly unknown[] };
type PiApi = {
	on(
		event:
			| "session_start"
			| "session_shutdown"
			| "agent_settled"
			| "agent_end"
			| "message_start"
			| "message_end"
			| "tool_execution_start"
			| "tool_execution_end"
			| "tool_result"
			| "goal_updated",
		handler: (event: unknown, context: Context) => void,
	): void;
	on(event: "agent_before_settle", handler: (event: SettleEvent) => object | undefined): void;
	sendUserMessage(content: string, options?: { readonly deliverAs: "steer" | "followUp" }): Promise<void> | void;
	sendMessage(
		message: { readonly customType: string; readonly content: string; readonly display: boolean },
		options: { readonly deliverAs: "nextTurn" },
	): Promise<void> | void;
	registerCommand?(
		name: string,
		options: {
			readonly description: string;
			getArgumentCompletions?(prefix: string): ReadonlyArray<{ readonly value: string; readonly label: string }> | null;
			handler(args: string, context: { readonly ui: { notify(message: string, level: "info"): void } }): void;
		},
	): void;
};

const CACHE_REFRESH_MS = 30_000;
const SWEEP_MS = 500;
// A busy job writes many files a second; their watch events start at most one sweep a second, the first at once.
const EVENT_SWEEP_MS = 1_000;
// Each timer tick re-checks this share of settled records, so one refresh cycle takes CACHE_REFRESH_MS without a pause.
const REFRESH_TICKS = CACHE_REFRESH_MS / SWEEP_MS;
// Watch events reopen a changed record; the refresh only recovers a lost event. Past 600 records its cycle grows instead
// of its cost: 4,000 records take about 3.5 minutes.
const REFRESH_MAX = 10;
// Herdr drops pane metadata after its TTL; an unchanged label is re-sent well before then.
const METADATA_TTL_MS = 180_000;
const METADATA_REFRESH_MS = 60_000;
// The tail Limen keeps on the coordinator tab, with or without the highlight mark.
const TAB_TAIL = /(?:\s*·\s*(?:◆\s+)?\d+\s+(?:running|finished))+$/;
type FinishedJob = { readonly id: string; readonly label: string; readonly state: string; readonly finishedAt: number };
type HerdrPane = { readonly binary: string; readonly pane: string };

// Toast words for a done job; one whose ticket check left items open asks for a decision before landing.
const PLAIN_DONE = {
	title: "done; next step: land it",
	next: "land it, or name the check that blocks landing",
	toast: "done; next step: land it, or name the check that blocks landing",
};
const OPEN_DONE = {
	title: "done with open checks; decide before landing",
	next: "continue the job, start a review, or accept each open check with a reason",
	toast: "done with open checks; decide each before landing",
};

// The package this hook runs from. Pi's /reload loads its changed files into an open session.
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const CHANGED = "[limen] Limen changed on disk after this session loaded it; /reload loads the new version.";
/**
 * Whether a file of the package's code, in `hook/` or `src/`, changed after `since`. A folder that a checkout removes or
 * locks while it reads reads as no change: a wake must never fail on this line.
 */
function codeChangedSince(since: number): boolean {
	try {
		return ["hook", "src"].some((folder) =>
			readdirSync(join(PACKAGE, folder), { recursive: true, encoding: "utf8" }).some(
				(name) => (statSync(join(PACKAGE, folder, name), { throwIfNoEntry: false })?.mtimeMs ?? 0) > since,
			),
		);
	} catch {
		return false;
	}
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: split pending: hook factory, handlers share its state
export default function limenWake(pi: PiApi): void {
	// When this session loaded the code it runs; the first wake after a change on disk says so, once (F974).
	let loadedAt: number | undefined = Date.now();
	let watcher: FSWatcher | undefined;
	let sweepTimer: NodeJS.Timeout | undefined;
	let changeTimer: NodeJS.Timeout | undefined;
	let eventSweepAt = 0;
	let statusBody = "";
	let active = false;
	let muted = false;
	let session: Context | undefined;
	let sessionGeneration = 0;
	let jobsDir: string | undefined;
	let sessionId = "";
	let limenDir: string | undefined;
	let lastSweepAt = 0;
	// A run that a job wake started; at its end a coordinator with no running job gets the complaint step (F963).
	let wakeRun = false;
	let initialSweep = false;
	let footerAlive = true;
	let footerNoted = false;
	let herdr: HerdrPane | undefined;
	let herdrSeq = Date.now();
	let herdrMetadata: string | undefined;
	let herdrMetadataAt = 0;
	let tabTail: string | undefined;
	let tabRetryAt = 0;
	let ownerTurnAt = 0;
	let finishedCache:
		| { readonly key: string; readonly until: number; readonly jobs: readonly FinishedJob[] }
		| undefined;
	const firstDead = new Map<string, number>();
	// Records with nothing left to deliver here, oldest first. A watch event, a fallback due time, or the refresh reopens one.
	const settled = new Set<string>();
	const fallbackDue = new Map<string, number>();
	// Fallbacks settled only because this session owns no job; a new subscription anywhere reopens them.
	const unowned = new Set<string>();
	// Other sessions' finished jobs past their grace: this sweep's, and those this session already heard counted.
	let orphans: string[] = [];
	const told = new Set<string>();
	// Finished jobs whose branch this session already asked Git about; a landed one is marked `_landed`.
	const landChecked = new Set<string>();
	// The job-line files of each finished record read so far; a watch event naming the record drops its entry.
	const facts = new Map<string, RecordFacts>();
	// Facts learned since `.limen/jobs-index` was last saved.
	let indexStale = false;
	let refreshTicks = 0;
	// The sorted jobs listing. An event naming a record it lacks, a top-level event, or the cache timer reads it again.
	let listing: { readonly ids: readonly string[]; readonly known: ReadonlySet<string> } | undefined;
	// Jobs that had left the start queue before this session began; their start is old news here.
	const startedEarlier = new Set<string>();
	let ownsJobs: boolean | undefined;
	let cacheExpiresAt = 0;
	let sweeping = false;
	const coordinator = coordinatorSignals();
	let injectedThisSweep = false;
	type PendingDelivery = {
		readonly claim: string;
		readonly delivered: string;
		readonly message: string;
		readonly blocked: () => void;
		accepted: boolean;
		entered: boolean;
		answered: boolean;
		errored: boolean;
		settled: boolean;
	};
	const pendingDeliveries = new Map<string, PendingDelivery>();
	const activeDeliveries = new Set<string>();
	const herdrCall = (args: readonly string[]) => {
		if (!herdr) {
			return;
		}
		try {
			execFile(herdr.binary, args, { timeout: 2_000 }, () => {}).unref();
		} catch {
			// Herdr reporting is advisory; durable state remains on disk.
		}
	};
	const herdrReport = (body: string, title: string, pulses: readonly Pulse[] = [], watched = 0) => {
		if (!herdr) {
			return;
		}
		const jobs = `${pulses.length} RUNNING · ${watched} watched · ${pulses.length - watched} unwatched`;
		const label = `${jobs} · ${body}`;
		const on = highlightOn();
		const agent = limenText(herdrDisplayAgent(pulses, session?.isIdle() === true), on);
		const signature = `${title}\0${label}\0${agent}`;
		if (signature === herdrMetadata && Date.now() - herdrMetadataAt < METADATA_REFRESH_MS) {
			return;
		}
		herdrMetadata = signature;
		herdrMetadataAt = Date.now();
		const change = body
			? [
					"--title",
					limenText(title, on),
					"--display-agent",
					agent,
					"--token",
					`limen=${limenText(label, on)}`,
					"--state-label",
					limenStateLabel("idle", label, on),
					"--state-label",
					limenStateLabel("done", label, on),
				]
			: ["--clear-title", "--display-agent", agent, "--clear-token", "limen", "--clear-state-labels"];
		herdrSeq += 1;
		herdrCall([
			"pane",
			"report-metadata",
			herdr.pane,
			"--source",
			"limen",
			"--seq",
			String(herdrSeq),
			...change,
			"--ttl-ms",
			String(METADATA_TTL_MS),
		]);
	};
	const releaseHerdr = () => {
		if (!herdr) {
			return;
		}
		herdrSeq += 1;
		herdrCall([
			"pane",
			"report-metadata",
			herdr.pane,
			"--source",
			"limen",
			"--seq",
			String(herdrSeq),
			"--clear-title",
			"--clear-display-agent",
			"--clear-token",
			"limen",
			"--clear-state-labels",
		]);
	};
	const stopTimers = () => {
		if (sweepTimer) {
			clearInterval(sweepTimer);
		}
		sweepTimer = undefined;
		if (changeTimer) {
			clearTimeout(changeTimer);
		}
		changeTimer = undefined;
	};
	const dropFooter = (reason: string) => {
		footerAlive = false;
		statusBody = "";
		if (footerNoted || !limenDir) {
			return;
		}
		footerNoted = true;
		try {
			appendFileSync(
				join(limenDir, "log"),
				`[limen ${new Date().toISOString()}] coordinator footer disabled: ${reason}; wake delivery remains active\n`,
			);
		} catch {
			// Delivery and the liveness stamp remain the durable signals when this note cannot be written.
		}
	};
	const setStatus = (value: string | undefined) => {
		if (!session || !footerAlive) {
			return;
		}
		try {
			session.ui.setStatus("limen", value);
		} catch {
			dropFooter("setStatus failed");
		}
	};
	const retire = (reportHerdr = true) => {
		active = false;
		sessionGeneration += 1;
		session = undefined;
		stopTimers();
		statusBody = "";
		if (reportHerdr) {
			herdrReport("", "");
		}
	};
	const clearStatus = (reportHerdr = true) => {
		statusBody = "";
		setStatus(undefined);
		if (reportHerdr) {
			herdrReport("", "");
		}
	};
	const drawStatus = () => {
		if (!active || !footerAlive || muted || !statusBody || !session) {
			return;
		}
		setStatus(statusBody);
	};
	const sessionOwns = (jobs: string) => {
		if (ownsJobs === undefined) {
			ownsJobs = sessionOwnsJobs(jobs, sessionId);
		}
		return ownsJobs;
	};
	const reopen = (id: string) => {
		settled.delete(id);
		fallbackDue.delete(id);
		unowned.delete(id);
	};
	const reopenAll = () => {
		settled.clear();
		fallbackDue.clear();
		unowned.clear();
	};
	const settle = (jobs: string, id: string, left: ReturnType<typeof deliveryLeft>) => {
		const job = join(jobs, id);
		if (left === "open") {
			return;
		}
		if (left === "fallback" && !sessionOwns(jobs)) {
			unowned.add(id);
		} else if (left === "fallback" && !told.has(id) && !orphans.includes(id)) {
			// A due fallback stays open while the session is busy or muted; one inside its grace waits for its due time.
			const due = fallbackDueAt(job);
			if (due <= Date.now()) {
				return;
			}
			fallbackDue.set(id, due);
		}
		settled.add(id);
	};
	// A lost watch event leaves a finished record's facts stale: one stat tells a changed folder; subscribers are asked again.
	const recheckFacts = (jobs: string, id: string) => {
		const fact = facts.get(id);
		const job = join(jobs, id);
		if (fact && fact.stamp !== recordStamp(job)) {
			facts.delete(id);
			return;
		}
		const subscribers = fact?.subscribers ? readSubscribers(job) : undefined;
		if (fact && subscribers && subscribers.join("\n") !== fact.subscribers?.join("\n")) {
			Object.assign(fact, { subscribers, mine: undefined, sealed: false });
			indexStale = true;
		}
	};
	// The oldest share of settled records is checked again; one that still owes nothing moves to the back unobserved.
	const refreshSettled = (jobs: string) => {
		const now = Date.now();
		for (const [id, due] of fallbackDue) {
			if (due <= now) {
				reopen(id);
			}
		}
		let share = Math.min(settled.size, refreshTicks * Math.min(REFRESH_MAX, Math.ceil(settled.size / REFRESH_TICKS)));
		refreshTicks = 0;
		for (const id of settled) {
			if (share <= 0) {
				break;
			}
			share -= 1;
			reopen(id);
			recheckFacts(jobs, id);
			if (deliveryLeft(join(jobs, id), sessionId) === "nothing") {
				settled.add(id);
			}
		}
	};
	const jobIds = (jobs: string) => {
		if (!listing || !watcher) {
			const ids = readdirSync(jobs).sort();
			listing = { ids, known: new Set(ids) };
		}
		return listing.ids;
	};
	// Limen owns the tab tail; the coordinator owns the stem. Rewriting only on a tail change keeps this to a spawn, a completion, a land, or an owner turn.
	const updateTabTail = (jobs: string, running: readonly string[], finished: readonly FinishedJob[]) => {
		const tab = process.env.HERDR_TAB_ID?.trim();
		if (!herdr || !tab) {
			return;
		}
		const count = running.filter((id) => text(join(jobs, id, "origin-tab")) === tab).length;
		// The finished count is news since the owner last spoke; the job line keeps naming older finished jobs.
		const fresh = finished.filter(
			({ id, finishedAt }) => finishedAt >= ownerTurnAt && text(join(jobs, id, "origin-tab")) === tab,
		).length;
		const counts = [count > 0 ? `${count} running` : "", fresh > 0 ? `${fresh} finished` : ""].filter(Boolean);
		const tail = counts.length ? ` · ${limenText(counts.join(" · "))}` : "";
		if (tail === tabTail || Date.now() < tabRetryAt) {
			return;
		}
		const current = tabLabel(herdr.binary, tab);
		if (current === undefined) {
			// Herdr did not answer: the tail stays unwritten. A later pass tries again; a hung Herdr blocks once per refresh.
			tabRetryAt = Date.now() + CACHE_REFRESH_MS;
			return;
		}
		tabTail = tail;
		const stem = current.replace(TAB_TAIL, "").trim();
		// A tab still carrying Herdr's own number was never named by a coordinator; decorating it would invent a stem.
		if (!stem || /^\d+$/.test(stem)) {
			return;
		}
		const next = `${stem}${tail}`;
		if (next !== current) {
			herdrCall(["tab", "rename", tab, next]);
		}
	};
	// Lands and closes happen in Git and spec/, outside the jobs directory: refresh when a job leaves the running set, after each coordinator turn, and on the cache timer.
	const finishedNow = async (jobs: string, running: readonly string[]): Promise<readonly FinishedJob[]> => {
		const key = running.join("\n");
		if (finishedCache && finishedCache.key === key && Date.now() < finishedCache.until) {
			return finishedCache.jobs;
		}
		// Without watch events no saved fact can be trusted: every record is read, as before the facts existed.
		if (!watcher) {
			facts.clear();
		}
		const { found, learned } = await finishedJobs(
			jobs,
			jobIds(jobs),
			process.env.HERDR_TAB_ID?.trim(),
			sessionId,
			facts,
		);
		finishedCache = { key, until: Date.now() + CACHE_REFRESH_MS, jobs: found };
		indexStale ||= learned > 0;
		// The first save asks every finished record whether it owes a wake: a second later, so the loop runs between.
		const dir = indexStale && watcher ? limenDir : undefined;
		if (dir) {
			indexStale = false;
			setTimeout(() => saveIndex(dir, facts), 1_000).unref();
		}
		return found;
	};
	const updateStatus = async (jobs: string, running: readonly string[], generation: number) => {
		const finished = await finishedNow(jobs, running);
		const next = await jobDisplay(jobs, sessionId, running, finished);
		if (!active || generation !== sessionGeneration) {
			return;
		}
		updateTabTail(jobs, running, finished);
		if (!next) {
			clearStatus();
			return;
		}
		statusBody = limenText(next.status);
		herdrReport(next.summary, next.title, next.pulses, next.watched);
		drawStatus();
	};
	const notifyHerdr = (job: string, id: string, state: string, label: string, branch: string, slot: string) => {
		if (!claimMarker(job, "herdr", slot)) {
			return;
		}
		const done = state === "done" && openChecks(job).length > 0 ? OPEN_DONE : PLAIN_DONE;
		herdrCall([
			"notification",
			"show",
			limenText(state === "done" ? `limen: ${label} ${done.title}` : `limen: ${label} is ${state}`),
			"--body",
			state === "done" ? `job ${id} · branch ${branch} · ${done.next}` : `job ${id} · branch ${branch}`,
			"--sound",
			state === "done" ? "done" : "request",
		]);
	};
	const injectWake = (message: string): Promise<void> => {
		if (loadedAt !== undefined && codeChangedSince(loadedAt)) {
			loadedAt = undefined;
			// nextTurn: the line rides with this wake's turn, and the wake's own text stays as its delivery proof expects.
			void Promise.resolve(
				pi.sendMessage({ customType: "limen-changed", content: CHANGED, display: true }, { deliverAs: "nextTurn" }),
			).catch(() => {});
		}
		// First idle inject in a sweep is a real turn; later injects, and any inject while busy, are followUp.
		if (session?.isIdle() === true && !injectedThisSweep) {
			injectedThisSweep = true;
			return Promise.resolve(pi.sendUserMessage(message));
		}
		return Promise.resolve(pi.sendUserMessage(message, { deliverAs: "followUp" }));
	};
	const deliveryCallbacks = (message: string, blocked: () => void): DeliveryCallbacks => ({
		blocked,
		protected(claim) {
			const pending = pendingDeliveries.get(claim);
			return Boolean(pending && (pending.entered || session?.isIdle() !== true));
		},
		pending(claim, delivered) {
			pendingDeliveries.set(claim, {
				claim,
				delivered,
				message,
				blocked,
				accepted: false,
				entered: false,
				answered: false,
				errored: false,
				settled: false,
			});
			refreshClaim(claim);
		},
		accepted(claim) {
			const pending = pendingDeliveries.get(claim);
			if (pending) {
				pending.accepted = true;
			}
			confirmDeliveries();
		},
		released(claim) {
			pendingDeliveries.delete(claim);
			activeDeliveries.delete(claim);
		},
	});
	const sendCompletion = (jobs: string, id: string, state: string): boolean => {
		if (!session) {
			return false;
		}
		const job = join(jobs, id);
		const label = text(join(job, "label")) || id;
		const branch = text(join(job, "branch"));
		const repo = text(join(job, "repo"));
		const slot = sessionId;
		if (deliveryExists(job, sessionId)) {
			return false;
		}
		// A stopped delivery sends nothing, so it never builds the wake text.
		if (completionStopped(job)) {
			return false;
		}
		const blocked = () => {
			try {
				session?.ui.notify(`limen: ${label} wake was unconfirmed twice; automatic delivery stopped (${id})`, "info");
			} catch {
				dropFooter("ui.notify failed");
			}
		};
		const eligible = () => {
			if (recoverClaims(job, (claim) => pendingDeliveries.has(claim))) {
				blocked();
			}
			if (!isTerminal(stateOf(jobs, id)) || !routable(job)) {
				return false;
			}
			// A fallback that an older Limen claimed or delivered still counts as the delivery.
			return (
				subscribed(job, sessionId) &&
				!existsSync(join(job, "notify", "claims", "_fallback")) &&
				!existsSync(join(job, "notify", "delivered", "_fallback"))
			);
		};
		const message = completionWake(job, label, state, id, branch, repo, { session: sessionId });
		const routed = claimDelivery(
			job,
			slot,
			eligible,
			() => {
				// Toast always — steers alone are easy to miss on a busy coordinator, and workers' steer inbox is not this session.
				try {
					session?.ui.notify(
						state === "done"
							? `limen: ${label} ${openChecks(job).length ? OPEN_DONE.toast : PLAIN_DONE.toast} (${id})`
							: `limen: ${label} is ${state}; inspect failure (${id})`,
						"info",
					);
				} catch {
					dropFooter("ui.notify failed");
				}
				return injectWake(message);
			},
			deliveryCallbacks(message, blocked),
		);
		if (routed) {
			notifyHerdr(job, id, state, label, branch, slot);
		}
		return routed;
	};
	// biome-ignore lint/complexity/noExcessiveLinesPerFunction: split pending: wake advisory delivery
	const sendAdvisory = (jobs: string, id: string): boolean => {
		if (!session) {
			return false;
		}
		const job = join(jobs, id);
		const genuine = text(join(job, "advisory"));
		const uncertainty = genuine ? undefined : readHostedUncertainty(job);
		if (
			!genuine &&
			(!uncertainty ||
				Date.now() - uncertainty.since < HOSTED_UNCERTAINTY_MS ||
				session.isIdle() !== true ||
				injectedThisSweep)
		) {
			return false;
		}
		const advisory = uncertainty ? hostedUncertaintyText(uncertainty) : genuine;
		const family = genuine ? "_advisory" : "_uncertainty";
		const label = text(join(job, "label")) || id;
		const branch = text(join(job, "branch"));
		const repo = text(join(job, "repo"));
		const slot = `${family}.${sessionId}`;
		if (deliveryExists(job, slot)) {
			return false;
		}
		const kind = uncertainty ? "ownership observation unavailable" : noteKind(advisory);
		const blocked = () => {
			try {
				session?.ui.notify(
					`limen: ${label} advisory wake was unconfirmed twice; automatic delivery stopped (${id})`,
					"info",
				);
			} catch {
				dropFooter("ui.notify failed");
			}
		};
		const eligible = () => {
			if (recoverClaims(job, (claim) => pendingDeliveries.has(claim))) {
				blocked();
			}
			if (stateOf(jobs, id) !== "running" || !routable(job)) {
				return false;
			}
			if (uncertainty) {
				if (
					readHostedUncertainty(job)?.since !== uncertainty.since ||
					text(join(job, "advisory")) ||
					session?.isIdle() !== true ||
					injectedThisSweep
				) {
					return false;
				}
			} else if (!text(join(job, "advisory"))) {
				return false;
			}
			// A fallback that an older Limen claimed or delivered still counts as the delivery.
			return (
				subscribed(job, sessionId) &&
				!existsSync(join(job, "notify", "claims", `${family}._fallback`)) &&
				!existsSync(join(job, "notify", "delivered", `${family}._fallback`))
			);
		};
		let message = advisoryWake(job, label, id, branch, repo, advisory);
		if (uncertainty) {
			message = `Limen job ${JSON.stringify(label)} (${id}) on branch ${branch}: ${advisory}. The job was running at dispatch. Inspect the saved observation; do not infer a timeout or stop authority from it.`;
		} else if (kind === "silent") {
			// One line: a silence is news, not a report. The job runs on.
			message = `Limen job ${JSON.stringify(label)} (${id}) on branch ${branch}: ${advisory}.`;
		}
		const routed = claimDelivery(
			job,
			slot,
			eligible,
			() => {
				if (uncertainty) {
					if (!eligible()) {
						return false;
					}
					injectedThisSweep = true;
					return Promise.resolve(pi.sendUserMessage(message));
				}
				try {
					session?.ui.notify(
						kind === "errored" ? `limen: ${label} last turn failed (${id})` : `limen: ${label} is ${kind} (${id})`,
						"info",
					);
				} catch {
					dropFooter("ui.notify failed");
				}
				return injectWake(message);
			},
			deliveryCallbacks(message, blocked),
		);
		if (routed) {
			notifyHerdr(job, id, kind, label, branch, slot);
		}
		return routed;
	};
	// A job that waited in the start queue tells its own session once that it started; the slot is its own receipt family.
	const sendStart = (jobs: string, id: string): boolean => {
		const job = join(jobs, id);
		const slot = `_start.${sessionId}`;
		const message = text(join(job, "start-notice"));
		if (!session || !message || startedEarlier.has(id) || deliveryExists(job, slot)) {
			return false;
		}
		const label = text(join(job, "label")) || id;
		const blocked = () => {
			try {
				session?.ui.notify(`limen: ${label} start notice was unconfirmed twice; delivery stopped (${id})`, "info");
			} catch {
				dropFooter("ui.notify failed");
			}
		};
		const eligible = () => {
			if (recoverClaims(job, (claim) => pendingDeliveries.has(claim))) {
				blocked();
			}
			return stateOf(jobs, id) === "running" && subscribed(job, sessionId) && !existsSync(join(job, "queued"));
		};
		return claimDelivery(job, slot, eligible, () => injectWake(message), deliveryCallbacks(message, blocked));
	};
	// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: split pending: job observer in the wake hook
	const observe = (jobs: string, id: string) => {
		if (existsSync(join(jobs, id, "group"))) {
			return;
		}
		if (!session || !routable(join(jobs, id))) {
			return;
		}
		const state = stateOf(jobs, id);
		if (!isObservable(state)) {
			return;
		}
		const job = join(jobs, id);
		const own = subscribed(job, sessionId);
		const label = text(join(job, "label")) || id;
		const branch = text(join(job, "branch"));
		// A job in the start queue has not started: the toast waits for its handshake and for it to leave the queue.
		const waiting = !text(join(job, "pid")) || existsSync(join(job, "queued"));
		if (own && state === "running" && !muted && !waiting && claimMarker(job, "started", sessionId)) {
			try {
				session.ui.notify(`limen: ${label} started (${id})`, "info");
			} catch {
				dropFooter("ui.notify failed");
			}
		}
		if (muted) {
			return;
		}
		if (state === "running") {
			if (own && !waiting && existsSync(join(job, "start-notice"))) {
				sendStart(jobs, id);
			}
			const stamp = text(join(job, "advisory")) ? "advisory" : "ownership-uncertainty";
			if (!existsSync(join(job, stamp))) {
				return;
			}
			// Another session's job is its own business: no report of it enters this session.
			if (own) {
				sendAdvisory(jobs, id);
			}
			return;
		}
		if (own && !deliveryExists(job, sessionId) && !deliveryExists(job, "_fallback")) {
			notifyHerdr(job, id, state, label, branch, sessionId);
		}
		if (own) {
			sendCompletion(jobs, id, state);
		} else if (oldEnoughForFallback(job) && sessionOwns(jobs) && !told.has(id) && !orphans.includes(id)) {
			orphans.push(id);
		}
	};
	// A fallback carries no report: the jobs stay in `limen status`, and this session hears one line with their count.
	const tellWaiting = () => {
		if (!orphans.length) {
			return;
		}
		const line =
			orphans.length === 1
				? "1 finished job of another session waits in `limen status`; its report stays there."
				: `${orphans.length} finished jobs of other sessions wait in \`limen status\`; their reports stay there.`;
		for (const id of orphans) {
			told.add(id);
		}
		orphans = [];
		const content = `[limen] ${line}`;
		// nextTurn: the line waits for this session's next turn and starts none.
		void Promise.resolve()
			.then(() => pi.sendMessage({ customType: "limen-waiting", content, display: true }, { deliverAs: "nextTurn" }))
			.catch(() => dropFooter("sendMessage failed"));
	};
	const confirmDeliveries = () => {
		for (const pending of pendingDeliveries.values()) {
			if (!pending.accepted || !pending.settled) {
				continue;
			}
			if (!pending.errored && pending.entered && pending.answered) {
				confirmClaim(pending.claim, pending.delivered);
			} else if (recordUnconfirmed(pending.claim)) {
				pending.blocked();
			}
			pendingDeliveries.delete(pending.claim);
		}
	};
	const refreshPendingClaims = () => {
		for (const pending of pendingDeliveries.values()) {
			refreshClaim(pending.claim);
		}
	};
	const stampSweep = () => {
		if (!limenDir || Date.now() - lastSweepAt < CLAIM_STALE_MS) {
			return;
		}
		lastSweepAt = Date.now();
		try {
			writeFileSync(join(limenDir, "last-sweep"), `${new Date(lastSweepAt).toISOString()}\n${sessionId}\n`);
		} catch {
			// F043 treats an absent or stale stamp as no listener; never claim liveness we could not write.
		}
		// A ping whose deliverer died or slept past its backoff goes out again while this coordinator listens.
		void resendQueuedPings(limenDir).catch(() => {});
	};
	const sweep = () => {
		if (!active || !session || !jobsDir || sweeping) {
			return;
		}
		sweeping = true;
		void finishSweep(jobsDir);
	};
	// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: split pending: finish sweep in the wake hook
	const finishSweep = async (jobs: string) => {
		const generation = sessionGeneration;
		injectedThisSweep = false;
		refreshPendingClaims();
		stampSweep();
		try {
			// Watch events invalidate individual records; a rolling refresh recovers missed events and manual wake repair.
			if (Date.now() >= cacheExpiresAt) {
				ownsJobs = undefined;
				listing = undefined;
				cacheExpiresAt = Date.now() + CACHE_REFRESH_MS;
			}
			refreshSettled(jobs);
			const { observe: ids, running } = collectSweep(jobs, jobIds(jobs), settled);
			if (initialSweep) {
				initialSweep = false;
				for (const id of running) {
					if (text(join(jobs, id, "advisory")) || readHostedUncertainty(join(jobs, id))) {
						observe(jobs, id);
					}
				}
			}
			await reapDeadJobs(jobs, firstDead, Date.now(), running);
			await markLanded(jobs, ids, sessionId, landChecked);
			if (!active || generation !== sessionGeneration) {
				return;
			}
			for (const id of ids) {
				const job = join(jobs, id);
				if (stateOf(jobs, id) === "running" && !routable(job)) {
					enrollLegacyRunning(job);
				}
				if (deliveryLeft(job, sessionId) === "nothing") {
					settled.add(id);
					continue;
				}
				observe(jobs, id);
				// Observing can claim or deliver, so the verdict is read again.
				settle(jobs, id, deliveryLeft(job, sessionId));
			}
			tellWaiting();
			await updateStatus(
				jobs,
				running.filter((id) => stateOf(jobs, id) === "running"),
				generation,
			);
		} catch {
			// Display and delivery are advisory; durable state remains on disk.
		} finally {
			sweeping = false;
			if (active && generation !== sessionGeneration) {
				sweep();
			}
		}
	};
	const scheduleSweep = () => {
		if (!active || changeTimer) {
			return;
		}
		// Events inside the second after the last event sweep fold into one trailing sweep; the timer still sweeps meanwhile.
		changeTimer = setTimeout(
			() => {
				changeTimer = undefined;
				eventSweepAt = Date.now();
				sweep();
			},
			Math.max(50, eventSweepAt + EVENT_SWEEP_MS - Date.now()),
		);
		changeTimer.unref();
	};
	const jobsChanged = (filename: string | null) => {
		if (progressFilename(filename)) {
			return;
		}
		const path = filename?.replaceAll("\\", "/") ?? "";
		const id = path.split("/")[0];
		if (!filename) {
			reopenAll();
			facts.clear();
		} else if (id) {
			reopen(id);
			facts.delete(id);
		}
		if (!(id && path.includes("/") && listing?.known.has(id))) {
			listing = undefined;
		}
		// Claims do not schedule sweeps, but deleting a delivered slot must reopen a cached job on the next timer tick.
		if (notifyBookkeeping(filename)) {
			return;
		}
		if (!filename || !path.includes("/") || /^[^/]+\/notify(?:\/subscribers(?:\/|$)|$)/.test(path)) {
			ownsJobs = undefined;
			for (const unownedId of unowned) {
				reopen(unownedId);
			}
		}
		scheduleSweep();
	};
	// A job already running when this session starts: its own tab's job is subscribed, and its start is old news here.
	const enrollRunning = (jobs: string, jobId: string) => {
		const job = join(jobs, jobId);
		const tab = process.env.HERDR_TAB_ID?.trim();
		if (!routable(job)) {
			enrollLegacyRunning(job);
		}
		// A job recording origin-pane is woken through Herdr at finalize; subscribing here would wake the same coordinator twice.
		if (tab && text(join(job, "origin-tab")) === tab && !text(join(job, "origin-pane"))) {
			subscribeSession(job, sessionId);
		}
		if (subscribed(job, sessionId) && text(join(job, "pid")) && !existsSync(join(job, "queued"))) {
			claimMarker(job, "started", sessionId);
			startedEarlier.add(jobId);
		}
	};
	pi.on("session_start", (_event, context) => {
		if (process.env.LIMEN_JOB === "1" || process.env.LIMEN_WAKE === "0") {
			return;
		}
		const root = projectRoot(context.cwd);
		if (!root) {
			return;
		}
		coordinator.start(root, context);
		stopTimers();
		const id = context.sessionManager.getSessionId();
		if (!SESSION_ID.test(id)) {
			return;
		}
		const jobs = join(root, ".limen", "jobs");
		try {
			mkdirSync(jobs, { recursive: true });
		} catch {
			return;
		}
		void registerProject(root).catch(() => {});
		active = true;
		sessionGeneration += 1;
		session = context;
		jobsDir = jobs;
		limenDir = join(root, ".limen");
		sessionId = id;
		lastSweepAt = 0;
		initialSweep = true;
		footerAlive = true;
		footerNoted = false;
		tabTail = undefined;
		tabRetryAt = 0;
		ownerTurnAt = 0;
		finishedCache = undefined;
		pendingDeliveries.clear();
		activeDeliveries.clear();
		firstDead.clear();
		reopenAll();
		facts.clear();
		refreshTicks = 0;
		listing = undefined;
		startedEarlier.clear();
		ownsJobs = undefined;
		cacheExpiresAt = 0;
		herdr = herdrTarget();
		const saved = loadIndex(limenDir);
		for (const jobId of readdirSync(jobs)) {
			// A finished record that did not change since a session saved it is not read; one that owes no wake starts settled.
			const known = saved.get(jobId);
			if (known && known.stamp === recordStamp(join(jobs, jobId))) {
				facts.set(jobId, known);
				if (known.sealed) {
					settled.add(jobId);
				}
			} else if (stateOf(jobs, jobId) === "running") {
				enrollRunning(jobs, jobId);
			}
		}
		watcher = watch(jobs, { recursive: true }, (_event, filename) => jobsChanged(filename));
		watcher.unref();
		watcher.on("error", () => {
			watcher?.close();
			// Without events the listing is read on every sweep again.
			watcher = undefined;
			cacheExpiresAt = 0;
			clearStatus();
		});
		sweepTimer = setInterval(() => {
			refreshTicks += 1;
			sweep();
		}, SWEEP_MS);
		sweepTimer.unref();
		sweep();
	});
	pi.on("message_start", (event) => {
		const message = eventMessage(event);
		if (message?.role !== "user") {
			return;
		}
		// Every Limen wake opens with "Limen job"; any other user message is the owner's turn and resets the title's finished count.
		if (message.content.startsWith("Limen job ")) {
			wakeRun = true;
		} else {
			ownerTurnAt = Date.now();
		}
		const pending = [...pendingDeliveries.values()].find(
			(candidate) => !candidate.entered && candidate.message === message.content,
		);
		if (!pending) {
			return;
		}
		pending.entered = true;
		activeDeliveries.add(pending.claim);
	});
	pi.on("message_end", (event) => {
		const message = eventMessage(event);
		if (message?.role !== "assistant") {
			return;
		}
		coordinator.messageEnd(message.stopReason, message.content);
		const failed = message.stopReason === "error" || message.stopReason === "aborted";
		for (const claim of activeDeliveries) {
			const pending = pendingDeliveries.get(claim);
			if (!pending) {
				continue;
			}
			if (failed) {
				pending.errored = true;
			} else {
				pending.answered = true;
			}
		}
	});
	pi.on("agent_settled", () => {
		// An aborted run skips agent_before_settle; its wake must not ask at the end of the owner's next run.
		wakeRun = false;
		coordinator.settled();
		for (const pending of pendingDeliveries.values()) {
			pending.settled = true;
		}
		confirmDeliveries();
		activeDeliveries.clear();
		finishedCache = undefined;
		sweep();
	});
	// A coordinator session ends by an owner action that leaves no model turn. The end of the wake run that closes its
	// last running job is the last moment it acts on its own, so the step comes there, once per such run (F963).
	pi.on("agent_before_settle", (event) => {
		const ended = wakeRun && event.outcome === "completed";
		wakeRun = false;
		const root = limenDir ? dirname(limenDir) : undefined;
		const pane = process.env.HERDR_ENV === "1" ? (process.env.HERDR_PANE_ID?.trim() ?? "") : "";
		const ask = active && ended && root ? coordinatorStep(root, sessionId, pane) : undefined;
		if (!ask) {
			return;
		}
		const entry = { type: "custom_message", customType: "limen-complaint-step", content: ask, display: false };
		return { entries: [...(event.entries ?? []), entry], continue: true };
	});
	// omp ends a run with agent_end and never emits agent_settled; willContinue marks a run that goes on. Pi's agent_end
	// carries no willContinue, and its agent_settled follows. The coordinator counts the first end of each turn.
	pi.on("agent_end", (event) => {
		if (event && typeof event === "object" && "willContinue" in event && event.willContinue !== true) {
			coordinator.settled();
		}
	});
	pi.on("session_shutdown", () => {
		coordinator.shutdown();
		if (!active && !sweepTimer) {
			return;
		}
		watcher?.close();
		watcher = undefined;
		for (const pending of pendingDeliveries.values()) {
			try {
				writeFileSync(join(pending.claim, "live"), "closed\n");
			} catch {
				// The claim may already have been confirmed or recovered.
			}
		}
		pendingDeliveries.clear();
		activeDeliveries.clear();
		retire(false);
		releaseHerdr();
	});
	pi.on("tool_execution_start", (event) => coordinator.toolStart(event));
	pi.on("tool_execution_end", (event) => coordinator.toolEnd(event));
	pi.on("tool_result", (event) => coordinator.toolResult(event));
	pi.on("goal_updated", (event) => coordinator.goalUpdated(event));
	if (process.env.LIMEN_JOB === "1") {
		return;
	}
	pi.registerCommand?.("limen", {
		description: "Mute or resume limen job display and wakes for this session; highlight on|off marks Limen's text",
		getArgumentCompletions(prefix) {
			const items = ["on", "off", "highlight on", "highlight off"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value }));
			return items.length ? items : null;
		},
		handler(args, commandContext) {
			const request = args.trim();
			const highlight = /^highlight(?:\s+(on|off))?$/.exec(request);
			if (highlight) {
				// The seat-wide switch, as `limen highlight`: this pane follows on its next sweep, open job tabs follow now.
				if (highlight[1]) {
					saveHighlight(highlight[1] === "on");
					void followHighlight(registeredProjects()).catch(() => {});
				}
				commandContext.ui.notify(`limen highlight ${highlightOn() ? "on" : "off"}\n${HIGHLIGHT_LEGEND}`, "info");
				return;
			}
			if (request === "on") {
				muted = false;
			} else if (request === "off") {
				muted = true;
			} else {
				muted = !muted;
			}
			if (active && session && jobsDir) {
				if (muted) {
					setStatus(undefined);
				} else {
					sweep();
				}
			}
			commandContext.ui.notify(`limen wake ${muted ? "off" : "on"}${active ? "" : " (inactive here)"}`, "info");
		},
	});
}

function collectSweep(
	jobs: string,
	ids: readonly string[],
	settled: ReadonlySet<string>,
): { readonly observe: string[]; readonly running: string[] } {
	const observe: string[] = [];
	const running: string[] = [];
	for (const id of ids) {
		if (settled.has(id)) {
			continue;
		}
		observe.push(id);
		if (stateOf(jobs, id) === "running") {
			running.push(id);
		}
	}
	return { observe, running };
}
export function progressFilename(filename: string | null): boolean {
	if (!filename) {
		return false;
	}
	// atomicWrite renames a temp sibling into place; the temp name is the same progress write.
	return /^[^/]+\/(activity|last-tool)(?:\.\d+\.[0-9a-f]+\.tmp)?$/.test(filename.replaceAll("\\", "/"));
}
/** The job line: each running job with its pulse, then each finished job with its state, until it lands or closes. */
async function jobDisplay(
	jobs: string,
	session: string,
	runningIds: readonly string[],
	finished: readonly FinishedJob[],
): Promise<
	| {
			readonly status: string;
			readonly title: string;
			readonly summary: string;
			readonly pulses: readonly Pulse[];
			readonly watched: number;
	  }
	| undefined
> {
	const running = await Promise.all(
		runningIds.map(async (id) => {
			const label = text(join(jobs, id, "label")) || id;
			const pulse = await pulseOf(jobs, id);
			const tool = text(join(jobs, id, "last-tool"));
			const watching = subscribed(join(jobs, id), session);
			return {
				label,
				pulse,
				watching,
				status: `${shortLabel(label)} ${pulse === "tool" && tool ? `${pulse}:${tool}` : pulse}${watching ? "" : " (unwatched)"}`,
			};
		}),
	);
	if (running.length === 0 && finished.length === 0) {
		return undefined;
	}
	const summary = [
		running.map(({ status }) => status),
		finished.map(({ label, state }) => `${shortLabel(label)} ${state}`),
	]
		.filter((names) => names.length > 0)
		.map((names) => `${names.slice(0, 3).join(" ")}${names.length > 3 ? ` +${names.length - 3}` : ""}`)
		.join(" · ");
	const title =
		running.length === 0
			? `Limen · ${finished.length} finished`
			: running.length === 1
				? `Limen · ${shortLabel(running[0]?.label ?? "")}`
				: `Limen · ${running.length} jobs · ${running
						.slice(0, 3)
						.map(({ label }) => shortLabel(label))
						.join(" ")}`;
	return {
		status: `limen ${running.length} · ${summary}`,
		title,
		summary,
		pulses: running.map(({ pulse }) => pulse),
		watched: running.filter(({ watching }) => watching).length,
	};
}
/**
 * Finished jobs this coordinator still answers for: terminal, spawned from its tab or watched by its session, not landed,
 * and not closed. `facts` keeps what each finished record said. `learned` counts what the saved index lacks: finished
 * records, subscribers and job-line details read, and branches found landed.
 */
async function finishedJobs(
	jobs: string,
	ids: readonly string[],
	tab: string | undefined,
	session: string,
	facts: Map<string, RecordFacts>,
): Promise<{ readonly found: FinishedJob[]; readonly learned: number }> {
	const root = dirname(dirname(jobs));
	// `limen close` and this line share one rule: a job leaves once every feature it names is done, dropped or archived.
	const closed = closedFeatures(root);
	const candidates: Array<{ readonly id: string; readonly fact: RecordFacts; readonly detail: RecordDetail }> = [];
	let learned = 0;
	for (const id of ids) {
		const job = join(jobs, id);
		let fact = facts.get(id);
		// A job not yet finished is live work and is read each time; a finished one again only after it changes.
		if (!fact || !isTerminal(fact.state)) {
			fact = readFacts(job);
			facts.set(id, fact);
			learned += isTerminal(fact.state) ? 1 : 0;
		}
		if (!isTerminal(fact.state) || fact.group || fact.landed) {
			continue;
		}
		if (fact.mine === undefined) {
			learned += fact.subscribers ? 0 : 1;
			fact.subscribers ??= readSubscribers(job);
			fact.mine = Boolean(tab && fact.tab === tab) || fact.subscribers.includes(session);
		}
		if (!fact.mine) {
			continue;
		}
		if (!fact.detail) {
			fact.detail = readDetail(job, id);
			learned += 1;
		}
		if (closedJobFeatures(fact.detail.label, id, closed).length === 0) {
			candidates.push({ id, fact, detail: fact.detail });
		}
	}
	learned += await markLineLanded(root, candidates);
	const found = candidates.flatMap(({ id, fact, detail: { label, finishedAt } }) =>
		fact.landed ? [] : [{ id, label, state: fact.state, finishedAt }],
	);
	return { found, learned };
}
/**
 * Marks the line's jobs whose branch landed; returns how many. Only a job with commits can land. Without commits it stays
 * until its feature closes or `limen prune` retires the record.
 */
async function markLineLanded(
	root: string,
	candidates: ReadonlyArray<{ readonly fact: RecordFacts; readonly detail: RecordDetail }>,
): Promise<number> {
	let landed = 0;
	for (const [repo, group] of Map.groupBy(
		candidates.filter(({ detail }) => detail.landable && detail.branch),
		({ detail }) => detail.repo,
	)) {
		try {
			const unlanded = await unlandedBranches(
				repo ? join(root, repo) : root,
				group.map(({ detail }) => detail.branch),
			);
			for (const { fact } of group.filter(({ detail }) => !unlanded.has(detail.branch))) {
				fact.landed = true;
				landed += 1;
			}
		} catch {
			// Git state unknown: the job stays visible rather than silently dropped.
		}
	}
	return landed;
}
/**
 * A finished job whose branch already landed owes no wake to any session: it gets the delivered slot `_landed`. Git is
 * asked once per job and session, and only for a job with commits that still owes a delivery here.
 */
async function markLanded(jobs: string, ids: readonly string[], session: string, checked: Set<string>): Promise<void> {
	const root = dirname(dirname(jobs));
	const owed = ids.filter((id) => {
		const job = join(jobs, id);
		const ask = !checked.has(id) && isTerminal(stateOf(jobs, id)) && deliveryLeft(job, session) !== "nothing";
		return ask && text(join(job, "commits")) !== "" && text(join(job, "branch")) !== "";
	});
	for (const [repo, group] of Map.groupBy(owed, (id) => text(join(jobs, id, "repo")))) {
		try {
			const branch = (id: string) => text(join(jobs, id, "branch"));
			const unlanded = await unlandedBranches(repo ? join(root, repo) : root, group.map(branch));
			for (const id of group.filter((each) => !unlanded.has(branch(each)))) {
				mkdirSync(join(jobs, id, "notify", "delivered", "_landed"), { recursive: true });
			}
		} catch {
			// Git state unknown: the wake goes as before.
		}
		for (const id of group) {
			checked.add(id);
		}
	}
}
async function pulseOf(jobs: string, id: string): Promise<Pulse> {
	const pid = Number(text(join(jobs, id, "pid")));
	const recorded = Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	const activity = text(join(jobs, id, "activity"));
	return derivePulse({
		alive: await ownerAlive(join(jobs, id)),
		queued: existsSync(join(jobs, id, "queued")),
		...(recorded !== undefined ? { pid: recorded } : {}),
		...(activity ? { activity } : {}),
	});
}
function projectRoot(cwd: string): string | undefined {
	let dir = resolve(cwd);
	for (;;) {
		if (existsSync(join(dir, ".agents", "limen"))) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			return undefined;
		}
		dir = parent;
	}
}
function notifyBookkeeping(filename: string | null): boolean {
	if (!filename) {
		return false;
	}
	return /(?:^|\/)notify\/(claims|delivered|unconfirmed|seat)(?:\/|$)/.test(filename.replaceAll("\\", "/"));
}
function eventMessage(
	event: unknown,
): { readonly role: string; readonly content: string; readonly stopReason?: string } | undefined {
	if (!event || typeof event !== "object" || !("message" in event)) {
		return undefined;
	}
	const message = event.message;
	if (!message || typeof message !== "object" || !("role" in message) || typeof message.role !== "string") {
		return undefined;
	}
	const content = "content" in message && Array.isArray(message.content) ? message.content : [];
	const textContent = content
		.filter((part): part is { readonly type: "text"; readonly text: string } =>
			Boolean(
				part &&
					typeof part === "object" &&
					"type" in part &&
					part.type === "text" &&
					"text" in part &&
					typeof part.text === "string",
			),
		)
		.map((part) => part.text)
		.join("\n");
	const stopReason = "stopReason" in message && typeof message.stopReason === "string" ? message.stopReason : undefined;
	return { role: message.role, content: textContent, ...(stopReason ? { stopReason } : {}) };
}
/** The tab's current name, so a rewritten tail preserves whatever stem the coordinator set. */
function tabLabel(binary: string, tab: string): string | undefined {
	const result = spawnSync(binary, ["tab", "get", tab], { encoding: "utf8", timeout: 2_000 });
	if (result.status !== 0 || !result.stdout) {
		return undefined;
	}
	try {
		const row: unknown = JSON.parse(result.stdout);
		const label = record(record(record(row).result).tab).label;
		return typeof label === "string" ? label : undefined;
	} catch {
		return undefined;
	}
}
function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
function herdrTarget(): HerdrPane | undefined {
	const binary = herdrBinary();
	const pane = process.env.HERDR_PANE_ID;
	if (!binary || process.env.HERDR_ENV !== "1" || !pane) {
		return undefined;
	}
	return { binary, pane };
}
// The display agent names the lead pane, so it describes the lead: an idle lead waits on its jobs; a working lead only counts them.
function herdrDisplayAgent(pulses: readonly Pulse[], leadIdle: boolean): string {
	if (!pulses.length) {
		return "Limen coordinator";
	}
	const dead = pulses.filter((pulse) => pulse === "dead").length;
	if (dead > 0) {
		return `⚠ Limen · ${dead} of ${pulses.length} needs attention`;
	}
	const jobs = `${pulses.length} ${pulses.length === 1 ? "job" : "jobs"}`;
	return leadIdle ? `Limen · waiting on ${jobs}` : `Limen · ${jobs}`;
}
function shortLabel(label: string): string {
	const name = label.trim();
	const feature = /\bF\d{3,}\b/i.exec(name)?.[0];
	if (!feature) {
		return name;
	}
	const legacy = /^(F\d{3,})(?:-([^\s]+))?(?:\s+(.+))?$/i.exec(name);
	const words = (legacy ? legacy[3] || legacy[2]?.replaceAll("-", " ") || "" : name.replace(feature, ""))
		.replace(/^[\s·-]+|[\s·-]+$/g, "")
		.replace(/\s+/g, " ");
	return words ? `${words} · ${feature.toUpperCase()}` : feature.toUpperCase();
}
function stateOf(jobs: string, id: string): string {
	return text(join(jobs, id, "state"));
}
function text(path: string): string {
	if (!existsSync(path)) {
		return "";
	}
	return readFileSync(path, "utf8").trim();
}
function isObservable(state: string): boolean {
	return state === "running" || isTerminal(state);
}
