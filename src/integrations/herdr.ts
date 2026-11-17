import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { closedFeatures, closedJobFeatures } from "../job/job.ts";
import { seatDir } from "../project/seat.ts";
import { ENGINES, type EngineId, engineProfile } from "../runtime/engine.ts";

export type HerdrPlace = {
	readonly workspace: string;
	readonly tab: string;
	readonly pane: string;
	readonly mode: "watch" | "log" | "hosted" | "diff";
};
export type HostedAgentStatus = "idle" | "working" | "blocked" | "done" | "unknown" | "missing";

/** `limen highlight on` puts this mark in front of every string Limen writes into Herdr; unmarked text is native. */
const LIMEN_MARK = "◆";
export const HIGHLIGHT_LEGEND = `${LIMEN_MARK} Limen: text Limen wrote into Herdr. No mark: native Herdr or Pi.`;
const highlightFile = () => join(seatDir(), "highlight");
/** The seat-wide reading aid. It is off until `limen highlight on` saves it in the seat folder. */
export function highlightOn(): boolean {
	const file = highlightFile();
	try {
		// A coordinator asks every sweep; the switch is usually off, so the absent file costs no thrown error.
		return existsSync(file) && readFileSync(file, "utf8").trim() === "on";
	} catch {
		return false;
	}
}
export function saveHighlight(on: boolean): void {
	if (on) {
		mkdirSync(seatDir(), { recursive: true });
		writeFileSync(highlightFile(), "on\n");
	} else {
		rmSync(highlightFile(), { force: true });
	}
}
/** A string Limen writes into Herdr: unchanged while the switch is off, behind the mark while it is on. */
export function limenText(text: string, on = highlightOn()): string {
	return on && text ? `${LIMEN_MARK} ${text}` : text;
}
/** A Limen state label takes the place of Herdr's own state word, so the marked label keeps that word in front. */
export function limenStateLabel(state: string, text: string, on = highlightOn()): string {
	return `${state}=${on ? `${state} ${LIMEN_MARK} ${text}` : text}`;
}
/**
 * A label Limen wrote, without the mark in front, for a lookup that compares it. The coordinator tab carries the mark
 * inside, after its stem; `TAB_TAIL` in `hook/wake.ts` reads that tail with or without it.
 */
function unmarked(label: string): string {
	return label.startsWith(`${LIMEN_MARK} `) ? label.slice(LIMEN_MARK.length + 1) : label;
}

export function herdrAvailable(): boolean {
	return process.env.HERDR_ENV === "1" && Boolean(herdrBinary());
}

export async function openWatchTab(input: {
	readonly jobDir: string;
	readonly label: string;
	readonly cwd: string;
	readonly logPath: string;
	readonly role: string;
}): Promise<HerdrPlace | undefined> {
	if (process.env.HERDR_ENV !== "1") {
		return;
	}
	return createTab({ ...input, label: `${input.label} · running`, mode: "watch", follow: true, focus: false });
}

export async function openHostedTab(input: {
	readonly jobDir: string;
	readonly label: string;
	readonly cwd: string;
	readonly workspaceCwd?: string;
	readonly role: string;
	readonly env: Readonly<Record<string, string>>;
}): Promise<HerdrPlace> {
	if (!herdrAvailable()) {
		throw new Error("hosted spawn requires Herdr (HERDR_ENV=1); use an ordinary job instead");
	}
	const place = await createTab({
		jobDir: input.jobDir,
		// Herdr reports a pane waiting for input as idle; the label carries the job state.
		label: `${input.label} · running`,
		cwd: input.cwd,
		workspaceCwd: input.workspaceCwd ?? input.cwd,
		logPath: `${input.jobDir}/log`,
		mode: "hosted",
		follow: false,
		focus: false,
		role: input.role,
		env: input.env,
		shellOnly: true,
	});
	if (!place) {
		throw new Error("herdr skipped opening the hosted tab");
	}
	return place;
}

export function startHostedPi(input: {
	readonly place: HerdrPlace;
	readonly name: string;
	readonly kind: string;
	readonly args: readonly string[];
	readonly timeoutMs?: number;
	readonly coordinatorTab?: string;
	readonly stopped?: () => boolean;
	readonly log?: (message: string) => void;
}): string {
	const herdr = requireHerdr();
	const readyMs = input.timeoutMs ?? 5_000;
	assertHostedStartActive(input.stopped);
	waitForShell(herdr, input.place.pane, 60_000, input.stopped);
	assertHostedStartActive(input.stopped);
	// Herdr 0.8 will not start an agent in a background pane. Focus, start, then restore.
	call(herdr, ["tab", "focus", input.place.tab]);
	try {
		assertHostedStartActive(input.stopped);
		waitForShell(herdr, input.place.pane, 15_000, input.stopped);
		assertHostedStartActive(input.stopped);
		let failed: unknown;
		for (const attempt of [1, 2] as const) {
			assertHostedStartActive(input.stopped);
			input.log?.(`hosted agent start attempt ${attempt}`);
			try {
				const started = call(
					herdr,
					[
						"agent",
						"start",
						input.name,
						"--kind",
						input.kind,
						"--pane",
						input.place.pane,
						"--timeout",
						String(readyMs),
						"--",
						...input.args,
					],
					readyMs + 250,
				);
				return agentTarget(started) || input.place.pane;
			} catch (error) {
				failed = error;
				const paneShellFailure =
					error instanceof Error && error.message === `agent target pane ${input.place.pane} is not an available shell`;
				if (attempt === 1 && paneShellFailure) {
					input.log?.(`hosted agent start attempt 1 failed: ${error.message}; waiting for shell before attempt 2`);
					try {
						waitForShell(herdr, input.place.pane, 15_000, input.stopped);
					} catch (waitError) {
						failed = waitError;
						break;
					}
					continue;
				}
				break;
			}
		}
		const live = locateHostedAgent(input.place.pane, engineProfile(input.kind).id);
		if (live) {
			input.log?.(
				`hosted agent ready after start warning: ${failed instanceof Error ? failed.message : String(failed)}`,
			);
			return live;
		}
		throw failed;
	} finally {
		const coordinator = input.coordinatorTab?.trim();
		if (coordinator && coordinator !== input.place.tab) {
			restoreCoordinatorFocus(herdr, input.place.tab, coordinator, input.log);
		}
	}
}

function assertHostedStartActive(stopped?: () => boolean): void {
	if (stopped?.()) {
		throw Object.assign(new Error("hosted start stopped by request"), { code: "hosted_start_stopped" });
	}
}

/** Give the coordinator its tab back only when the human has not already focused elsewhere during the start window. */
function restoreCoordinatorFocus(
	herdr: string,
	jobTab: string,
	coordinatorTab: string,
	log?: (message: string) => void,
): void {
	let focused: boolean | undefined;
	try {
		const row = asRecord(asRecord(call(herdr, ["tab", "get", jobTab])).tab);
		focused = typeof row.focused === "boolean" ? row.focused : undefined;
	} catch (error) {
		log?.(`focus check failed after hosted start: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (focused === false) {
		log?.("focus restore skipped: another tab took focus during hosted start");
		return;
	}
	try {
		const sep = coordinatorTab.indexOf(":");
		if (sep > 0) {
			call(herdr, ["workspace", "focus", coordinatorTab.slice(0, sep)]);
		}
		call(herdr, ["tab", "focus", coordinatorTab]);
		log?.(`coordinator tab restored${focused === undefined ? " (focus state unknown)" : ""}`);
	} catch (error) {
		log?.(`focus restore failed: ${error instanceof Error ? error.message : String(error)}; the job tab keeps focus`);
	}
}

/** True when a hosted agent is still present on the pane or under the given name. */
export function hostedAgentAlive(target: string): boolean {
	// Herdr `done` is unseen idle (tab never focused), not process exit. Only missing is gone.
	return hostedAgentStatus(target) !== "missing";
}

/** Hosted jobs end when the session ends or the agent is gone. Herdr idle/done is unseen background, not completion. */
export function hostedTerminalReason(
	status: HostedAgentStatus,
	sessionEnded: boolean,
): "hosted session ended" | "hosted agent ended" | undefined {
	if (sessionEnded) {
		return "hosted session ended";
	}
	if (status === "missing") {
		return "hosted agent ended";
	}
}

/** Live target for a hosted job whose recorded target stopped resolving cleanly: the agent found under a moved pane ID, or an unclassifiable but present process on the recorded pane. Undefined means genuinely gone. With read "fresh", returns "unknown" when Herdr cannot tell. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: split pending: hosted agent pane lookup
export function locateHostedAgent(
	target: string,
	engine: EngineId,
	agentName = "",
	read: "cached" | "fresh" = "cached",
): string | undefined {
	const concrete = read === "fresh";
	const status = hostedAgentStatus(target, read);
	if (concrete && status === "unknown") {
		return "unknown";
	}
	if (status !== "missing") {
		return target;
	}
	const herdr = herdrBinary();
	if (!herdr) {
		return concrete ? "unknown" : undefined;
	}
	let uncertain = false;
	try {
		const agents = asRecord(call(herdr, ["agent", "list"])).agents;
		if (Array.isArray(agents)) {
			for (const row of agents) {
				const agent = asRecord(row);
				if (agent.pane_id === target) {
					return target;
				}
				const name = String(asRecord(agent.agent).name ?? agent.name ?? "");
				const rowPane = typeof agent.pane_id === "string" ? agent.pane_id : undefined;
				if (agentName && rowPane && (name === agentName || name.startsWith(`${agentName}-`))) {
					return rowPane;
				}
			}
		} else {
			uncertain = true;
		}
	} catch {
		uncertain = true;
	}
	try {
		const info = asRecord(asRecord(call(herdr, ["pane", "process-info", "--pane", target])).process_info);
		const foreground = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
		const names = foreground.map((row) => String(asRecord(row).name ?? "").toLowerCase());
		if (names.some((n) => n === ENGINES[engine].binaryDefault || n === "node")) {
			return target;
		}
		if (!Array.isArray(info.foreground_processes)) {
			uncertain = true;
		}
	} catch (error) {
		if (!["target_not_found", "pane_not_found", "agent_not_found"].includes(String(errorCode(error)))) {
			uncertain = true;
		}
	}
	if (concrete && uncertain) {
		return "unknown";
	}
}

const SHELL_NAMES = new Set(["zsh", "bash", "sh", "fish", "nu", "pwsh", "powershell"]);
/** Pane must be at an interactive shell before `agent start`; new tabs often still run prompt hooks. */
function waitForShell(herdr: string, pane: string, timeoutMs: number, stopped?: () => boolean): void {
	const deadline = Date.now() + timeoutMs;
	let last = "";
	while (Date.now() < deadline) {
		assertHostedStartActive(stopped);
		try {
			const info = asRecord(asRecord(call(herdr, ["pane", "process-info", "--pane", pane])).process_info);
			const foreground = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
			const only = asRecord(foreground[0]);
			const name = String(only.name ?? "")
				.replace(/^-/, "")
				.toLowerCase();
			const pid = Number(only.pid);
			last = name || "none";
			const aligned =
				!Number.isFinite(pid) ||
				[info.shell_pid, info.foreground_process_group_id].every(
					(value) => !Number.isFinite(Number(value)) || Number(value) === pid,
				);
			if (foreground.length === 1 && SHELL_NAMES.has(name) && aligned) {
				return;
			}
		} catch (error) {
			last = error instanceof Error ? error.message : String(error);
		}
		spawnSync("sleep", ["0.2"], { stdio: "ignore" });
	}
	throw new Error(`hosted pane ${pane} did not become an idle shell (last: ${last})`);
}

const lastHostedStatus = new Map<string, HostedAgentStatus>();
const lastHostedFault = new Map<string, string>();

export function hostedAgentStatus(target: string, read: "cached" | "fresh" = "cached"): HostedAgentStatus {
	const fresh = read === "fresh";
	const herdr = herdrBinary();
	if (!herdr) {
		return fresh ? "unknown" : noteHostedFault(target, "herdr_unavailable");
	}
	try {
		const row = asRecord(call(herdr, ["agent", "get", target]));
		const raw = asRecord(row.agent).agent_status ?? row.agent_status;
		const status =
			raw === "idle" || raw === "working" || raw === "blocked" || raw === "done" || raw === "unknown" ? raw : "unknown";
		lastHostedStatus.set(target, status);
		lastHostedFault.delete(target);
		return status;
	} catch (error) {
		const rawCode = errorCode(error);
		const code = typeof rawCode === "string" && rawCode ? rawCode : "herdr_error";
		if (code === "agent_not_found" || code === "target_not_found") {
			lastHostedStatus.delete(target);
			lastHostedFault.delete(target);
			return "missing";
		}
		return fresh ? "unknown" : noteHostedFault(target, code);
	}
}

function errorCode(error: unknown): unknown {
	if (typeof error !== "object" || error === null) {
		return;
	}
	if (!("code" in error)) {
		return;
	}
	return error.code;
}

function noteHostedFault(target: string, code: string): HostedAgentStatus {
	if (lastHostedFault.get(target) !== code) {
		lastHostedFault.set(target, code);
		const jobDir = process.env.LIMEN_JOB_DIR?.trim();
		if (jobDir) {
			void appendFile(`${jobDir}/log`, `[limen ${new Date().toISOString()}] herdr agent get failed: ${code}\n`);
		}
	}
	return lastHostedStatus.get(target) ?? "unknown";
}

export function hostedLaunchParent(target: string): number {
	try {
		const info = asRecord(
			asRecord(call(requireHerdr(), ["pane", "process-info", "--pane", target], 2_000)).process_info,
		);
		return Number(info.shell_pid);
	} catch {
		return 0;
	}
}
export function hostedForegroundPid(target: string, pid: number): "present" | "mismatch" | "unavailable" {
	const herdr = herdrBinary();
	if (!herdr) {
		return "unavailable";
	}
	try {
		const info = asRecord(asRecord(call(herdr, ["pane", "process-info", "--pane", target], 2_000)).process_info);
		if (!Array.isArray(info.foreground_processes)) {
			return "unavailable";
		}
		return info.foreground_processes.some((value) => asRecord(value).pid === pid) ? "present" : "mismatch";
	} catch {
		return "unavailable";
	}
}

export function stopHostedAgent(target: string): void {
	const herdr = herdrBinary();
	if (!herdr) {
		return;
	}
	try {
		call(herdr, ["agent", "send-keys", target, "ctrl+c"]);
		spawnSync("sleep", ["0.2"], { stdio: "ignore" });
		call(herdr, ["agent", "send-keys", target, "ctrl+c"]);
	} catch {
		// Best-effort; supervisor finalizes when the agent disappears.
	}
}

/** Closes a hosted job's pane, and with it the engine that runs there. */
export function closeHostedPane(pane: string): void {
	const herdr = herdrBinary();
	if (!herdr) {
		return;
	}
	try {
		call(herdr, ["pane", "close", pane]);
	} catch {
		// The pane is gone already or Herdr is down; the stop finalizes the job either way.
	}
}

/** Make a hosted stall visible without depending on a coordinator session. */
export function reportHostedStall(input: {
	readonly pane: string;
	readonly label: string;
	readonly duration: string;
	readonly notify: boolean;
}): void {
	const herdr = herdrBinary();
	if (!herdr) {
		return;
	}
	const stalled = `⚠ stalled ${input.duration}`;
	const on = highlightOn();
	if (input.pane) {
		advisoryCall(herdr, [
			"pane",
			"report-metadata",
			input.pane,
			"--source",
			"limen",
			"--display-agent",
			limenText(stalled, on),
			...["idle", "done", "blocked"].flatMap((state) => ["--state-label", limenStateLabel(state, stalled, on)]),
		]);
	}
	if (input.notify) {
		advisoryCall(herdr, [
			"notification",
			"show",
			limenText(`limen: ${input.label} stalled`, on),
			"--body",
			stalled,
			"--sound",
			"request",
		]);
	}
}

/** Restore the role description installed by the hosted hook after a stall recovers. */
export function restoreHostedPane(pane: string, role: string): void {
	const herdr = herdrBinary();
	if (!herdr) {
		return;
	}
	advisoryCall(herdr, [
		"pane",
		"report-metadata",
		pane,
		"--source",
		"limen",
		"--display-agent",
		limenText(`limen ${role}`),
		"--clear-state-labels",
	]);
}

/** Terminal jobs leave no open tabs. A detached closer does the close so finalize never waits on Herdr; the closer records the result in the job log. */
export async function settleJobTab(jobDir: string): Promise<void> {
	const place = await readPlace(jobDir);
	if (!place) {
		return;
	}
	const herdr = herdrBinary();
	if (!herdr) {
		return skip(jobDir, "herdr is not available");
	}
	const foreign = await foreignTab(herdr, jobDir, place);
	if (foreign) {
		return appendFile(
			`${jobDir}/log`,
			`[limen ${new Date().toISOString()}] herdr tab ${place.tab} left open: ${foreign}\n`,
		);
	}
	const closer = `import { closeJobTab } from ${JSON.stringify(import.meta.url)}; await closeJobTab(${JSON.stringify(herdr)}, ${JSON.stringify(jobDir)}, ${JSON.stringify(place.tab)});`;
	try {
		const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "--eval", closer], {
			detached: true,
			stdio: "ignore",
		});
		child.once("error", (error) => void skip(jobDir, `tab close could not start: ${error.message}`).catch(() => {}));
		child.unref();
	} catch (error) {
		await skip(jobDir, error instanceof Error ? error.message : String(error));
	}
}

/**
 * Why the recorded tab is not this job's to close, or "" when it is. Herdr gives old tab IDs to other tabs, so the tab
 * is the job's only while its label is one Limen wrote for it (`<label> · …`). In a hosted job's pane, an engine that
 * is not the job's own (`engine-process`), such as a session Herdr resumed after its restart, keeps the tab open.
 */
async function foreignTab(herdr: string, jobDir: string, place: HerdrPlace): Promise<string> {
	let shown: unknown;
	try {
		shown = asRecord(asRecord(call(herdr, ["tab", "get", place.tab], 5_000)).tab).label;
	} catch (error) {
		return errorCode(error) === "tab_not_found" ? "" : "Herdr could not show it";
	}
	const label = (await text(`${jobDir}/label`)) || basename(jobDir);
	if (typeof shown !== "string" || !unmarked(shown).startsWith(`${label} · `)) {
		return `its label ${JSON.stringify(shown)} is not one Limen wrote for this job`;
	}
	const [kind, engine] = await Promise.all([text(`${jobDir}/engine`), text(`${jobDir}/engine-process`)]);
	const other = paneForeground(place.pane).find(({ name, pid }) => name === (kind || "pi") && String(pid) !== engine);
	return place.mode === "hosted" && other ? `another ${other.name} (pid ${other.pid}) runs in its pane` : "";
}
/** The foreground processes of a pane; none when Herdr cannot tell. */
function paneForeground(pane: string): ReadonlyArray<{ readonly name: unknown; readonly pid: unknown }> {
	const herdr = herdrBinary();
	try {
		const info = asRecord(asRecord(call(herdr ?? "", ["pane", "process-info", "--pane", pane], 2_000)).process_info);
		const rows = Array.isArray(info.foreground_processes) ? info.foreground_processes.map(asRecord) : [];
		return rows.map((row) => ({ name: row.name, pid: row.pid }));
	} catch {
		return [];
	}
}

/** The detached closer: close the tab, retry a refusal once, and record the result in the job log. */
export async function closeJobTab(herdr: string, jobDir: string, tab: string): Promise<void> {
	const note = (message: string) =>
		appendFile(`${jobDir}/log`, `[limen ${new Date().toISOString()}] herdr tab close ${tab}: ${message}\n`).catch(
			() => {},
		);
	let refusal = "";
	for (const attempt of [1, 2]) {
		try {
			call(herdr, ["tab", "close", tab], 10_000);
			return note(attempt === 1 ? "closed" : "closed on retry");
		} catch (error) {
			if (errorCode(error) === "tab_not_found") {
				return note("already closed");
			}
			refusal = error instanceof Error ? error.message : String(error);
			if (attempt === 1) {
				await note(`refused (${refusal}); retrying once`);
				await delay(1_000);
			}
		}
	}
	await note(`failed after one retry (${refusal})`);
	// The tab stays open; its label must stop saying running.
	const [label, state] = await Promise.all([text(`${jobDir}/label`), text(`${jobDir}/state`)]);
	advisoryCall(herdr, ["tab", "rename", tab, limenText(`${label || basename(jobDir)} · ${state || "finished"}`)]);
}

/**
 * Open job tabs follow the switch. A tab a job record names is renamed only while its label is one Limen wrote for
 * that job (`<label> · …`), so a tab ID that Herdr gave to another tab later keeps its name. Returns the count.
 */
export async function followHighlight(roots: readonly string[], on = highlightOn()): Promise<number> {
	const herdr = herdrBinary();
	if (!herdr) {
		return 0;
	}
	const listed = asRecord(call(herdr, ["tab", "list"], 5_000)).tabs;
	const open = new Map<string, string>();
	for (const row of Array.isArray(listed) ? listed.map(asRecord) : []) {
		if (typeof row.tab_id === "string" && typeof row.label === "string") {
			open.set(row.tab_id, row.label);
		}
	}
	let renamed = 0;
	for (const { tab, label } of await jobTabs(roots, open)) {
		const current = unmarked(open.get(tab) ?? "");
		const next = limenText(current, on);
		if (current.startsWith(`${label} · `) && next !== open.get(tab)) {
			advisoryCall(herdr, ["tab", "rename", tab, next]);
			renamed += 1;
		}
	}
	return renamed;
}
/** Each open tab that a job record of these roots names, with that job's label. */
async function jobTabs(
	roots: readonly string[],
	open: ReadonlyMap<string, string>,
): Promise<ReadonlyArray<{ readonly tab: string; readonly label: string }>> {
	const found: Array<{ readonly tab: string; readonly label: string }> = [];
	for (const root of roots) {
		for (const id of await readdir(`${root}/.limen/jobs`).catch(() => [] as string[])) {
			const jobDir = `${root}/.limen/jobs/${id}`;
			const tabs = await Promise.all([text(`${jobDir}/herdr/tab`), text(`${jobDir}/herdr/diff/tab`)]);
			const label = tabs.some((tab) => open.has(tab)) ? (await text(`${jobDir}/label`)) || id : "";
			found.push(...tabs.filter((tab) => open.has(tab)).map((tab) => ({ tab, label })));
		}
	}
	return found;
}

/** The seat's notice: a Herdr notification, or a macOS one when Herdr cannot show it. Only Herdr's copy carries the mark. */
export async function showSeatNotification(title: string, body: string): Promise<boolean> {
	const herdr = herdrBinary();
	if (
		herdr &&
		(await notify(herdr, ["notification", "show", limenText(title), "--body", body, "--sound", "request"]))
	) {
		return true;
	}
	return notify("/usr/bin/osascript", [
		"-e",
		"on run argv",
		"-e",
		"display notification (item 2 of argv) with title (item 1 of argv)",
		"-e",
		"end run",
		"--",
		title,
		body,
	]);
}
function notify(command: string, args: readonly string[]): Promise<boolean> {
	const requested = Number(process.env.LIMEN_SEAT_NOTIFY_TIMEOUT_MS);
	const timeout = Number.isFinite(requested) && requested > 0 ? requested : 2_000;
	return new Promise((done) => execFile(command, args, { timeout }, (error) => done(!error)));
}

export async function openDiffTab(input: {
	readonly jobDir: string;
	readonly label: string;
	readonly cwd: string;
	readonly workspaceCwd: string;
	readonly hunk: string;
	readonly args: readonly string[];
}): Promise<string> {
	const herdr = requireHerdr();
	const recorded = await readPlace(input.jobDir, "diff");
	if (recorded && tabExists(herdr, recorded.tab)) {
		call(herdr, ["tab", "focus", recorded.tab]);
		return `focused ${input.label} diff`;
	}
	const place = await createTab({
		jobDir: input.jobDir,
		label: `${input.label} · diff`,
		cwd: input.cwd,
		workspaceCwd: input.workspaceCwd,
		logPath: `${input.jobDir}/log`,
		mode: "diff",
		follow: false,
		focus: true,
		herdr,
		shellOnly: true,
		record: "diff",
	});
	if (!place) {
		throw new Error("herdr skipped opening the diff tab");
	}
	call(herdr, ["pane", "run", place.pane, input.hunk, ...input.args]);
	return `opened ${input.label} diff`;
}

export async function openJobPlace(input: {
	readonly jobDir: string;
	readonly cwd: string;
	readonly running: boolean;
}): Promise<string> {
	const herdr = herdrBinary();
	if (!herdr) {
		throw new Error("herdr is not available");
	}
	const label = (await text(`${input.jobDir}/label`)) || basename(input.jobDir);
	const recorded = await readPlace(input.jobDir);
	const hosted = Boolean(await text(`${input.jobDir}/hosted`));
	try {
		if (recorded && tabExists(herdr, recorded.tab)) {
			call(herdr, ["tab", "focus", recorded.tab]);
			return `focused ${label}`;
		}
	} catch (error) {
		await skip(input.jobDir, error instanceof Error ? error.message : String(error));
	}
	// Hosted agents die with their tab; reopen is always a log view, never a resurrection.
	const state = (await text(`${input.jobDir}/state`)) || "done";
	const watch = input.running && !hosted;
	const place = await createTab({
		jobDir: input.jobDir,
		label: `${label} · ${state}`,
		cwd: input.cwd,
		logPath: `${input.jobDir}/log`,
		mode: watch ? "watch" : "log",
		follow: watch,
		focus: true,
		herdr,
	});
	if (!place) {
		throw new Error("herdr skipped");
	}
	return `opened ${label}`;
}

export async function closeFeatureTabs(input: { readonly root: string; readonly feature: string }): Promise<string> {
	const feature = /(?:^|\/)(F\d+)/i.exec(input.feature.trim())?.[1]?.toUpperCase();
	if (!feature) {
		throw new Error("close requires a feature like F012");
	}
	const closedSet = closedFeatures(input.root);
	if (!closedSet.has(feature)) {
		throw new Error(`${feature} is not in done/, dropped/ or spec/features/archive.tsv; leftover tabs stay`);
	}
	const herdr = herdrBinary();
	if (!herdr) {
		throw new Error("herdr is not available");
	}
	const coordinator = process.env.HERDR_TAB_ID?.trim();
	const entries = await readdir(`${input.root}/.limen/jobs`, { withFileTypes: true }).catch(() => []);
	let closed = 0;
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}
		const jobDir = `${input.root}/.limen/jobs/${entry.name}`;
		if (!closedJobFeatures(await text(`${jobDir}/label`), entry.name, closedSet).includes(feature)) {
			continue;
		}
		const places = await Promise.all([readPlace(jobDir), readPlace(jobDir, "diff")]);
		for (const place of places) {
			if (!place || place.tab === coordinator) {
				continue;
			}
			try {
				call(herdr, ["tab", "close", place.tab]);
				closed += 1;
			} catch (error) {
				await skip(jobDir, error instanceof Error ? error.message : String(error));
			}
		}
	}
	return `closed ${closed} leftover tab${closed === 1 ? "" : "s"} for ${feature}`;
}

async function createTab(input: {
	readonly jobDir: string;
	readonly label: string;
	readonly cwd: string;
	readonly workspaceCwd?: string;
	readonly logPath: string;
	readonly mode: HerdrPlace["mode"];
	readonly follow: boolean;
	readonly focus: boolean;
	readonly role?: string;
	readonly herdr?: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly shellOnly?: boolean;
	readonly record?: "diff";
}): Promise<HerdrPlace | undefined> {
	const herdr = input.herdr ?? herdrBinary();
	if (!herdr) {
		await skip(input.jobDir, "herdr is not available");
		return;
	}
	try {
		const { workspace, seeded } = ensureWorkspace(
			herdr,
			input.workspaceCwd ?? input.cwd,
			input.role ??
				((await text(`${input.jobDir}/role`)) || ((await text(`${input.jobDir}/candidate`)) ? "reviewer" : "worker")),
		);
		const envArgs = Object.entries(input.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
		const created = call(herdr, [
			"tab",
			"create",
			"--workspace",
			workspace,
			"--label",
			limenText(input.label),
			"--cwd",
			input.cwd,
			...envArgs,
			input.focus ? "--focus" : "--no-focus",
		]);
		const place: HerdrPlace = {
			workspace,
			tab: id(created, "tab", "tab_id"),
			pane: id(created, "root_pane", "pane_id"),
			mode: input.mode,
		};
		await recordPlace(input.jobDir, place, input.record);
		if (seeded) {
			advisoryCall(herdr, ["tab", "close", seeded]);
		}
		if (!input.shellOnly) {
			call(
				herdr,
				input.follow
					? ["pane", "run", place.pane, "tail", "-f", input.logPath]
					: ["pane", "run", place.pane, "tail", "-n", "+1", input.logPath],
			);
		}
		return place;
	} catch (error) {
		await skip(input.jobDir, error instanceof Error ? error.message : String(error));
	}
}

/** The one rule for the Herdr binary: `LIMEN_HERDR=0` turns Herdr off; another value must exist; otherwise `herdr` on PATH. */
export function herdrBinary(): string | undefined {
	const override = process.env.LIMEN_HERDR?.trim();
	if (override === "0") {
		return;
	}
	if (override) {
		return existsSync(override) ? override : undefined;
	}
	for (const dir of (process.env.PATH ?? "").split(":")) {
		const candidate = `${dir}/herdr`;
		if (dir && existsSync(candidate)) {
			return candidate;
		}
	}
}

function requireHerdr(): string {
	const herdr = herdrBinary();
	if (!herdr) {
		throw new Error("herdr is not available");
	}
	return herdr;
}

/** A created workspace is seeded with one empty tab; `seeded` names it so the first job tab can replace it. */
function ensureWorkspace(
	herdr: string,
	cwd: string,
	role: string,
): { readonly workspace: string; readonly seeded?: string } {
	const root = realpathSync(cwd);
	// Herdr has no immutable root field. Qualify the label; an unqualified legacy space proves nothing.
	const name = `${basename(root)} ${role}s · ${root}`;
	const listed = asRecord(call(herdr, ["workspace", "list"])).workspaces;
	let workspace: unknown;
	let matches = 0;
	if (Array.isArray(listed)) {
		for (const item of listed) {
			const row = asRecord(item);
			if (row.label !== name) {
				continue;
			}
			matches++;
			workspace = row.workspace_id;
		}
	}
	if (matches > 1) {
		throw new Error(`ambiguous Herdr role space: ${name} (${matches} matches)`);
	}
	if (matches && (typeof workspace !== "string" || !workspace)) {
		throw new Error(`Herdr role space has no workspace ID: ${name}`);
	}
	if (typeof workspace === "string") {
		return { workspace };
	}
	const created = call(herdr, ["workspace", "create", "--cwd", root, "--label", name, "--no-focus"]);
	const seeded = asRecord(asRecord(created).tab).tab_id;
	return {
		workspace: id(created, "workspace", "workspace_id"),
		...(typeof seeded === "string" && seeded ? { seeded } : {}),
	};
}

function tabExists(herdr: string, tab: string): boolean {
	try {
		return Boolean(id(call(herdr, ["tab", "get", tab]), "tab", "tab_id"));
	} catch {
		return false;
	}
}

function advisoryCall(herdr: string, args: readonly string[]): void {
	// These surfaces are additive. A slow or unavailable daemon must not stall supervision.
	spawnSync(herdr, args, { stdio: "ignore", timeout: 2_000 });
}

function call(herdr: string, args: readonly string[], timeout = 180_000): unknown {
	const result = spawnSync(herdr, args, { encoding: "utf8", timeout });
	if (result.error) {
		throw result.error;
	}
	if (result.status !== 0) {
		const raw = result.stderr.trim() || result.stdout.trim() || `herdr ${args[0]} failed`;
		try {
			const err = asRecord(asRecord(JSON.parse(raw)).error);
			const message = typeof err.message === "string" && err.message ? err.message : raw;
			const code = typeof err.code === "string" && err.code ? err.code : undefined;
			throw Object.assign(new Error(message), code ? { code } : {});
		} catch (error) {
			if (error instanceof Error && error.message !== raw) {
				throw error;
			}
		}
		throw new Error(raw);
	}
	const parsed: unknown = JSON.parse(result.stdout || "{}");
	return asRecord(parsed).result ?? parsed;
}

function id(result: unknown, object: string, field: string): string {
	const value = asRecord(asRecord(result)[object])[field];
	if (typeof value !== "string" || !value) {
		throw new Error(`herdr response missing ${object}.${field}`);
	}
	return value;
}

function agentTarget(result: unknown): string | undefined {
	const row = asRecord(result);
	const agent = asRecord(row.agent);
	for (const key of ["pane_id", "name", "agent_id", "target"] as const) {
		const value = agent[key] ?? row[key];
		if (typeof value === "string" && value) {
			return value;
		}
	}
	const pane = asRecord(row.pane).pane_id;
	if (typeof pane === "string" && pane) {
		return pane;
	}
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

async function recordPlace(jobDir: string, place: HerdrPlace, record?: "diff"): Promise<void> {
	const directory = record ? `${jobDir}/herdr/${record}` : `${jobDir}/herdr`;
	await mkdir(directory, { recursive: true });
	await Promise.all(
		(["workspace", "tab", "pane", "mode"] as const).map((name) =>
			writeFile(`${directory}/${name}`, `${place[name]}\n`),
		),
	);
}

async function readPlace(jobDir: string, record?: "diff"): Promise<HerdrPlace | undefined> {
	const directory = record ? `${jobDir}/herdr/${record}` : `${jobDir}/herdr`;
	const [workspace, tab, pane, mode] = await Promise.all(
		(["workspace", "tab", "pane", "mode"] as const).map((name) => text(`${directory}/${name}`)),
	);
	if (!workspace || !tab || !pane || (mode !== "watch" && mode !== "log" && mode !== "hosted" && mode !== "diff")) {
		return;
	}
	return { workspace, tab, pane, mode };
}

function text(path: string): Promise<string> {
	return readFile(path, "utf8").then(
		(value) => value.trim(),
		() => "",
	);
}

function skip(jobDir: string, message: string): Promise<void> {
	return appendFile(`${jobDir}/log`, `[limen ${new Date().toISOString()}] herdr skipped: ${message}\n`);
}
