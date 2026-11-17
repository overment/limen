import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { captureFinishAuthor, finishWebhookEnv } from "../integrations/finish-webhook.ts";
import { herdrAvailable, herdrBinary, openHostedTab, openWatchTab } from "../integrations/herdr.ts";
import type { GroupMember, GroupRun } from "../job/group-cabinet.ts";
import { claimMember, groupIdentity, groupLock, groupPath, teamRoute } from "../job/group-cabinet.ts";
import { syncLifecycle } from "../job/group-events.ts";
import { memberPacket, routeFlags } from "../job/group-packet.ts";
import { hostedAgentName, makeJobId, parseDuration, SESSION_ID } from "../job/job.ts";
import { publishJob } from "../job/publication.ts";
import { atomicWrite, finalizeJob } from "../job/record.ts";
import {
	addBranchWorktree,
	addDetachedWorktree,
	addNewWorktree,
	branchCommit,
	branchExists,
	commitHasFile,
	limenRoot,
	repoRoot,
	resolveCommit,
	spawnBaseCommit,
	workspaceRepository,
	workspaceRoot,
	worktreeForBranch,
} from "../project/git.ts";
import {
	inheritedPlanning,
	missingTicket,
	type PlanningSource,
	planningSource,
	privatePlanningTask,
	ticketPointers,
} from "../project/planning.ts";
import { signalProcessGroup, waitForProcessGroup } from "../runtime/contain.ts";
import { preflightDevin } from "../runtime/devin.ts";
import {
	defaultModel,
	type EngineId,
	type EngineProfile,
	engineBinary,
	preflightEngine,
	resolveSpawnEngine,
} from "../runtime/engine.ts";
import { liveJob } from "../runtime/reap.ts";
import { DEFAULT_PRIORITY, parsePriority, queuedLine } from "../runtime/start-queue.ts";
import { normalizeWorkerExtensions } from "../runtime/worker-extensions.ts";
import { launchHostedSupervisor, launchWrapper } from "../runtime/wrapper.ts";
import { hunkBinary } from "./diff.ts";
import { parseFlags } from "./flags.ts";

type SpawnOptions = {
	task: string;
	taskFile?: string;
	label?: string;
	branch?: string;
	base?: string;
	head?: string;
	repo?: string;
	model?: string;
	provider?: string;
	thinking?: string;
	timeoutMs?: number;
	prepare?: string;
	priority?: number;
	review: boolean;
	tab: boolean;
	detached: boolean;
	role?: string;
	engine?: string;
	extensions: string[];
};
const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export function resolvePreamble(root: string, role: string): string {
	const places = [`${root}/.agents/limen/${role}.md`, resolve(PACKAGE_ROOT, "templates", `${role}.md`)];
	for (const path of places) {
		if (existsSync(path)) {
			return path;
		}
	}
	throw new Error(
		`no preamble for role ${role} in ${places.join(" or ")}; write .agents/limen/${role}.md to add the role`,
	);
}
type WorktreePlan =
	| { readonly kind: "detach"; readonly path: string; readonly ref: string }
	| { readonly kind: "reuse"; readonly path: string; readonly branch: string }
	| { readonly kind: "add-branch"; readonly path: string; readonly branch: string }
	| { readonly kind: "add-new"; readonly path: string; readonly branch: string };
const HANDSHAKE_POLL_MS = 20;
const handshakeMs = (): number =>
	Number(process.env.LIMEN_HANDSHAKE_MS) > 0 ? Number(process.env.LIMEN_HANDSHAKE_MS) : 10_000;
export async function spawnCommand(
	args: readonly string[],
	cwd: string,
	coordinator?: { run: GroupRun; team: string },
): Promise<void> {
	const identity = coordinator ? undefined : await groupIdentity(cwd);
	const group = coordinator
		? { run: coordinator.run, team: coordinator.team, role: "coordinator" as const }
		: identity?.member
			? { run: identity.run, team: identity.member.team, role: "worker" as const }
			: undefined;
	if (identity?.member?.role === "worker") {
		throw new Error("group workers cannot launch jobs; ask their team coordinator");
	}
	if (group) {
		await groupLock(`${groupPath(group.run)}/launch`, () => spawnJob(args, cwd, group), "wait");
		return;
	}
	await spawnJob(args, cwd);
}
type SpawnGroup = { run: GroupRun; team: string; role: "coordinator" | "worker" };
type SpawnTask = { text: string; bytes: Buffer; raw: boolean };
/** Where the job is recorded and which repository its worktree comes from. */
type SpawnPlace = {
	readonly workspace: string | undefined;
	readonly currentRoot: string;
	readonly root: string;
	readonly source: PlanningSource;
	readonly repository: string;
	/** The repository whose one worktree root holds the job's worktree. */
	readonly home: string;
	readonly repo: string | undefined;
};
/** What the checks decided before any job record exists. */
type SpawnLaunch = {
	readonly cwd: string;
	readonly options: SpawnOptions & { readonly task: string; readonly label: string };
	readonly loaded: SpawnTask;
	readonly group: SpawnGroup | undefined;
	readonly hosted: boolean;
	readonly profile: EngineProfile;
	readonly model: string | undefined;
	readonly extensions: readonly string[];
	readonly notificationSession: string | undefined;
	readonly coordinatorTab: string | undefined;
	readonly coordinatorPane: string | undefined;
	readonly place: SpawnPlace;
	readonly task: string;
};
type SpawnRecord = {
	readonly jobDir: string;
	readonly id: string;
	readonly taskBody: string | Uint8Array;
	readonly branch: string;
	readonly worktree: string;
	readonly base: string;
	readonly role: string;
	readonly member: GroupMember | undefined;
	readonly candidate: string | undefined;
};
/** A recorded job with its worktree, ready to start in a Herdr pane or as a detached wrapper. */
type SpawnedJob = {
	readonly jobDir: string;
	readonly id: string;
	readonly root: string;
	readonly worktree: string;
	readonly preamble: string;
	readonly role: string;
	readonly memberDeadline: number | undefined;
	/** What the wrapper or supervisor runs after its handshake: prune keeping the spawner's checkout, then --prepare. */
	readonly setup: { readonly LIMEN_SETUP_KEEP: string; readonly LIMEN_SETUP_PREPARE: string };
};
async function spawnJob(args: readonly string[], cwd: string, group?: SpawnGroup): Promise<void> {
	const parsed = parseSpawnArgs(args);
	const profile = resolveSpawnEngine(parsed.engine);
	if (profile.id === "devin") {
		preflightDevin(parsed, group !== undefined);
	}
	await checkLaunchAuthority(parsed, group);
	const hosted = chooseHostedLaunch(parsed, group !== undefined);
	const loaded = await readSpawnTask(parsed.task, parsed.taskFile, cwd);
	const options = {
		...parsed,
		task: loaded.text,
		label: parsed.label ?? (loaded.text.trim().split(/\r?\n/, 1)[0]?.trim().slice(0, 80) || "job"),
	};
	// Devin's API takes a mode, not a model; without --model the organization's default mode runs.
	const model = profile.id === "devin" ? options.model : (options.model ?? defaultModel(options.review));
	const extensions = await launchExtensions(group, options.extensions, cwd, profile.id);
	if (profile.id !== "devin") {
		preflightEngine(profile, model, options.provider);
	}
	const notificationSession = currentNotificationSession();
	const coordinatorTab = process.env.HERDR_TAB_ID?.trim();
	// A group member never subscribes a session, so its pane stays recorded even under Pi: it is the lead's route when the group hook is not running.
	const coordinatorPane = herdrWakePane(group ? undefined : notificationSession);
	const place = resolveSpawnPlace(cwd, group, options.repo);
	const task =
		!loaded.raw && place.workspace ? workspaceTask(loaded.text, place.root, options.repo ?? "") : loaded.text;
	await recordSpawnedJob({
		cwd,
		options,
		loaded,
		group,
		hosted,
		profile,
		model,
		extensions,
		notificationSession,
		coordinatorTab,
		coordinatorPane,
		place,
		task,
	});
}
/** Outside a group no job may claim the owner-facing lead; a group launch keeps its recorded route and branches. */
async function checkLaunchAuthority(parsed: SpawnOptions, group: SpawnGroup | undefined): Promise<void> {
	if (!group) {
		const roleClaim = claimsOwnerFacingLead(parsed.role);
		if (roleClaim) {
			throw new Error(roleClaim);
		}
		return;
	}
	const run = group.run;
	const route = teamRoute(run, group.team);
	if (
		parsed.engine !== route.engine ||
		parsed.provider !== route.provider ||
		parsed.model !== route.model ||
		parsed.thinking !== route.thinking
	) {
		throw new Error(`group launches require the team route explicitly: ${routeFlags(route)}`);
	}
	if (
		parsed.repo ||
		(parsed.branch && !parsed.review) ||
		(parsed.role && parsed.role !== group.role) ||
		parsed.timeoutMs
	) {
		throw new Error(
			"group launches use isolated new branches, recorded roles and deadlines; omit --repo, ordinary --branch and --timeout",
		);
	}
	if (parsed.review) {
		const teamBranches = await Promise.all(
			run.members
				.filter((member) => member.team === group.team)
				.map((member) => text(`${run.root}/.limen/jobs/${member.id}/branch`)),
		);
		if (!teamBranches.includes(parsed.branch ?? "")) {
			throw new Error("group review requires a candidate branch owned by this team");
		}
	}
}
/** True for a Herdr pane, false for a detached wrapper. Only --tab hosts; a group without a mode flag keeps Herdr's pane. */
function chooseHostedLaunch(parsed: SpawnOptions, grouped: boolean): boolean {
	const herdr = herdrAvailable();
	const hosted = parsed.detached ? false : parsed.tab || (grouped && herdr);
	if (parsed.tab && parsed.detached) {
		throw new Error("--tab and --detached cannot be combined");
	}
	if (hosted && parsed.timeoutMs) {
		throw new Error("hosted jobs have no timeout; omit --timeout or use --detached");
	}
	if (hosted && !herdr) {
		throw new Error("hosted spawn requires Herdr (HERDR_ENV=1); use --detached for an ordinary job");
	}
	return hosted;
}
/** A group launch takes its team's recorded extensions; --extension must then name the same ones. */
async function launchExtensions(
	group: SpawnGroup | undefined,
	requested: readonly string[],
	cwd: string,
	engine: EngineId,
): Promise<string[]> {
	const recorded = group?.run.teamExtensions?.[group.team];
	const extensions = await normalizeWorkerExtensions(recorded ?? requested, cwd, engine);
	if (
		recorded &&
		requested.length &&
		JSON.stringify(await normalizeWorkerExtensions(requested, cwd, engine)) !== JSON.stringify(extensions)
	) {
		throw new Error("group launches require the recorded team extensions; omit --extension to inherit them");
	}
	return extensions;
}
function resolveSpawnPlace(cwd: string, group: SpawnGroup | undefined, repoFlag: string | undefined): SpawnPlace {
	const workspace = group ? undefined : workspaceRoot(cwd);
	const currentRoot = workspace ?? repoRoot(cwd);
	const root = group?.run.root ?? limenRoot(cwd);
	// A job that spawns from its own worktree passes on its recorded planning source and workspace repository.
	const inherited = group || workspace ? undefined : inheritedPlanning(root, currentRoot);
	const source = group ? (group.run.planningSource ?? "committed") : (inherited?.source ?? planningSource(root));
	if (workspace && !repoFlag) {
		throw new Error("workspace spawn requires --repo <immediate-child>");
	}
	if (!workspace && repoFlag) {
		throw new Error("--repo is available only from a non-Git workspace coordinator");
	}
	let repository = currentRoot;
	if (workspace) {
		repository = workspaceRepository(root, repoFlag ?? "");
	} else if (group) {
		repository = root;
	}
	// From a job's own worktree the child's worktree goes in the root of the repository the plant prunes, not in a root
	// nested beside that worktree; the base stays the spawning checkout's HEAD.
	let home = repository;
	if (inherited) {
		home = inherited.repo ? workspaceRepository(root, inherited.repo) : root;
	}
	return { workspace, currentRoot, root, source, repository, home, repo: repoFlag ?? inherited?.repo };
}
/** Plans the worktree, claims the member slot, writes the job record and prints its ID, then creates the worktree and starts the job. */
async function recordSpawnedJob(launch: SpawnLaunch): Promise<void> {
	const { options, group, place } = launch;
	const { root, repository } = place;
	const role = options.review ? "reviewer" : (group?.role ?? options.role ?? "worker");
	const pinnedBase = options.base ? resolveCommit(repository, options.base, "--base") : undefined;
	const pinnedHead = options.head ? resolveCommit(repository, options.head, "--head") : undefined;
	const preamble = resolvePreamble(root, role);
	const id = makeJobId(options.label);
	const jobsRoot = `${root}/.limen/jobs`;
	await mkdir(jobsRoot, { recursive: true });
	const branch = options.branch ?? `limen/${id}`;
	const worktreeRoot = `${dirname(place.home)}/.${basename(place.home)}-limen-worktrees`;
	const requestedPath = `${worktreeRoot}/${id}`;
	await mkdir(worktreeRoot, { recursive: true });
	const plan = await planWorktree({
		root: repository,
		requestedPath,
		branch,
		review: options.review,
		jobsRoot,
		...(place.repo ? { repo: place.repo } : {}),
		...(options.branch ? { requestedBranch: options.branch } : {}),
	});
	if (pinnedHead && branchCommit(repository, branch) !== pinnedHead) {
		throw new Error(`pinned review head moved before spawn: ${branch} is not at ${pinnedHead}`);
	}
	const baseCommit = plan.kind === "add-new" ? spawnBaseCommit(repository) : branchCommit(repository, branch);
	// Every ticket is checked before the job record exists.
	const task = await checkedTickets(place, launch.task, baseCommit, plan.path);
	const member = group ? await claimMember(group.run, group.team, group.role, id) : undefined;
	await noteRunningJobs(jobsRoot, options.label);
	const jobDir = `${jobsRoot}/${id}`;
	const candidate = options.review ? branchCommit(repository, branch) : undefined;
	const base = pinnedBase ?? baseCommit;
	const taskBody = await jobTaskBody({ ...launch, task }, candidate, member);
	await publishSpawnedJob(launch, { jobDir, id, taskBody, branch, worktree: plan.path, base, role, member, candidate });
	// The ID prints once the record exists, so a caller killed during the rest still names its job.
	console.log(id);
	try {
		const worktree = executeWorktree(place.repository, plan);
		const setup = {
			LIMEN_SETUP_KEEP: place.currentRoot,
			LIMEN_SETUP_PREPARE: options.prepare ?? process.env.LIMEN_PREPARE?.trim() ?? "",
		};
		const memberDeadline = member?.deadline;
		await launchSpawnedJob(launch, { jobDir, id, root, worktree, preamble, role, memberDeadline, setup });
	} catch (error) {
		await finalizeJob(jobDir, "failed", `${group ? "group launch" : "spawn"} failed: ${String(error)}`);
		throw error;
	}
}
/**
 * Committed planning: the job reads each relative ticket in its own worktree, so it must be in the commit that worktree
 * starts from. Private planning: each pointer becomes an absolute path, found in the spawning checkout first, then in
 * the plant. A job worktree that spawns can go away before its child; the child's own worktree starts from the same
 * commit and lives as long as the child, so a ticket committed there is read in the child's worktree.
 */
async function checkedTickets(place: SpawnPlace, task: string, base: string, worktree: string): Promise<string> {
	const { currentRoot, root, repository } = place;
	if (place.source === "private") {
		const lasting = (path: string) => (commitHasFile(repository, base, path) ? join(worktree, path) : undefined);
		return privatePlanningTask(root, task, currentRoot === root ? undefined : { root: currentRoot, lasting });
	}
	for (const { path } of ticketPointers(task)) {
		if (!isAbsolute(path) && !commitHasFile(repository, base, path)) {
			throw new Error(missingTicket(path, [`commit ${base.slice(0, 12)} of ${repository}`]));
		}
	}
	return task;
}
/** Says how many jobs already run, and warns about a bare feature-number label or a label a live job holds. */
async function noteRunningJobs(jobsRoot: string, label: string): Promise<void> {
	let running = 0;
	let held = false;
	for (const entry of await readdir(jobsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory() || !(await liveJob(`${jobsRoot}/${entry.name}`))) {
			continue;
		}
		running += 1;
		if ((await text(`${jobsRoot}/${entry.name}/label`)) === label) {
			held = true;
		}
	}
	if (running > 0) {
		console.log(`note: ${running} job${running === 1 ? "" : "s"} already running; starting another`);
	}
	if (/^F\d{3,}$/i.test(label)) {
		console.log("warning: label is only a feature number");
	}
	if (held) {
		console.log("warning: a live job already holds this label");
	}
}
async function jobTaskBody(
	launch: SpawnLaunch,
	candidate: string | undefined,
	member: GroupMember | undefined,
): Promise<string | Uint8Array> {
	const { task, loaded, group, place } = launch;
	// Private planning may rewrite ticket pointers, so its task is the checked text, not the raw bytes.
	let taskBody: string | Uint8Array = `${task.trim()}\n`;
	if (loaded.raw && place.source === "committed") {
		taskBody = loaded.bytes;
	} else if (candidate) {
		taskBody = `${task.trim()}\n\nCandidate commit: ${candidate}.\n`;
	}
	if (group && member) {
		taskBody = `${await memberPacket(group.run, group.team, member)}\n\n${taskBody}`;
	}
	return taskBody;
}
async function publishSpawnedJob(launch: SpawnLaunch, record: SpawnRecord): Promise<void> {
	const { cwd, group, place, notificationSession, coordinatorTab, coordinatorPane } = launch;
	const { member, candidate } = record;
	const finishConfig = finishWebhookEnv(place.root, cwd);
	await publishJob(record.jobDir, {
		task: record.taskBody,
		label: launch.options.label,
		branch: record.branch,
		worktree: record.worktree,
		base: record.base,
		role: record.role,
		engine: launch.profile.id,
		priority: launch.options.priority ?? DEFAULT_PRIORITY,
		...(launch.model ? { model: launch.model } : {}),
		extensions: launch.extensions,
		planningSource: place.source,
		finishAuthor: captureFinishAuthor(cwd, launch.loaded.text, Boolean(place.workspace)),
		...(place.repo ? { repo: place.repo } : {}),
		...(launch.hosted ? { agentName: hostedAgentName(record.id) } : {}),
		...(!group && notificationSession ? { notificationSession } : {}),
		...(coordinatorTab ? { originTab: coordinatorTab } : {}),
		...(coordinatorPane ? { originPane: coordinatorPane } : {}),
		...(group && member ? { group: { id: group.run.id, team: group.team, deadline: member.deadline } } : {}),
		...(candidate ? { candidate } : {}),
		...(finishConfig ? { finishConfig } : {}),
	});
}
/** Marks the job running, then starts it in a Herdr pane or as a detached wrapper. */
async function launchSpawnedJob(launch: SpawnLaunch, job: SpawnedJob): Promise<void> {
	const versions = capturedVersions(launch.profile).then((text) =>
		writeFile(`${job.jobDir}/versions`, text, { flag: "wx", flush: true }),
	);
	await atomicWrite(`${job.jobDir}/state`, "running\n");
	if (launch.group) {
		await syncLifecycle(launch.group.run, "skip");
	}
	if (launch.hosted) {
		await startHostedJob(launch, job, versions);
		return;
	}
	await startDetachedJob(launch, job, versions);
}
async function startHostedJob(launch: SpawnLaunch, job: SpawnedJob, versions: Promise<void>): Promise<void> {
	const { options, model } = launch;
	await startHosted({
		jobDir: job.jobDir,
		id: job.id,
		label: options.label,
		root: job.root,
		worktree: job.worktree,
		preamble: job.preamble,
		taskFile: `${job.jobDir}/task.md`,
		role: job.role,
		setup: job.setup,
		...(model ? { model } : {}),
		...(options.provider ? { provider: options.provider } : {}),
		...(options.thinking ? { thinking: options.thinking } : {}),
	});
	await versions.catch(() => {});
	console.log(`started ${options.label} (hosted)`);
	console.log(job.id);
}
async function startDetachedJob(launch: SpawnLaunch, job: SpawnedJob, versions: Promise<void>): Promise<void> {
	const { options, model, group } = launch;
	const { jobDir, id, root } = job;
	await openWatchTab({ jobDir, label: options.label, cwd: root, logPath: `${jobDir}/log`, role: job.role });
	const environment: Record<string, string> = {
		LIMEN_JOB_DIR: jobDir,
		LIMEN_WORKTREE: job.worktree,
		LIMEN_TASK_FILE: `${jobDir}/task.md`,
		LIMEN_PREAMBLE: job.preamble,
		LIMEN_JOB_ID: id,
		LIMEN_LABEL: options.label,
		LIMEN_CONTEXT_ROOT: root,
		...job.setup,
	};
	if (group) {
		environment.LIMEN_GROUP_ID = group.run.id;
		environment.LIMEN_TEAM_ID = group.team;
		environment.LIMEN_TIMEOUT_MS = String(Math.max(1, (job.memberDeadline ?? group.run.deadline) - Date.now()));
	}
	environment.LIMEN_PROVIDER = options.provider ?? "";
	environment.LIMEN_THINKING = options.thinking ?? "";
	if (model) {
		environment.LIMEN_MODEL = model;
	}
	if (options.timeoutMs) {
		environment.LIMEN_TIMEOUT_MS = String(options.timeoutMs);
	}
	let wrapperPid: number;
	try {
		wrapperPid = await launchWrapper(environment);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await versions.catch(() => {});
		await finalizeJob(jobDir, "failed", `failed to launch wrapper: ${message}`);
		throw error;
	}
	await waitForHandshake(jobDir, wrapperPid);
	const queued = await queuedLine(jobDir, options.label);
	const state = await text(`${jobDir}/state`);
	if (state !== "running") {
		const detail = await lastLimenDetail(jobDir);
		await versions.catch(() => {});
		console.log(detail ? `${state} ${options.label}\n${detail}` : `${state} ${options.label}`);
		console.log(id);
		return;
	}
	await versions.catch(() => {});
	console.log(queued ?? `started ${options.label}`);
	console.log(id);
}
export async function startHosted(input: {
	readonly jobDir: string;
	readonly id: string;
	readonly label: string;
	readonly root: string;
	readonly worktree: string;
	readonly preamble: string;
	readonly taskFile: string;
	readonly role: string;
	readonly model?: string;
	readonly provider?: string;
	readonly thinking?: string;
	readonly continueFile?: string;
	/** Spawn's setup for the supervisor to run after its handshake; a continue passes none. */
	readonly setup?: { readonly LIMEN_SETUP_KEEP: string; readonly LIMEN_SETUP_PREPARE: string };
}): Promise<void> {
	const agentName = hostedAgentName(input.id);
	const group = (await text(`${input.jobDir}/group`)) || "";
	const team = (await text(`${input.jobDir}/team`)) || "";
	try {
		await openHostedTab({
			jobDir: input.jobDir,
			label: input.label,
			cwd: input.worktree,
			workspaceCwd: input.root,
			role: input.role,
			env: {
				LIMEN_JOB: "1",
				LIMEN_HOSTED: "1",
				LIMEN_JOB_ID: input.id,
				LIMEN_JOB_LABEL: input.label,
				LIMEN_CONTEXT_ROOT: input.root,
				LIMEN_ROLE: input.role,
				LIMEN_GROUP_ID: group,
				LIMEN_TEAM_ID: team,
				HERDR_ENV: "1",
				PATH: `/usr/bin${process.env.PATH ? `:${process.env.PATH}` : ""}`,
			},
		});
		const supervisorPid = await launchHostedSupervisor({
			LIMEN_JOB_DIR: input.jobDir,
			LIMEN_WORKTREE: input.worktree,
			LIMEN_TASK_FILE: input.taskFile,
			LIMEN_PREAMBLE: input.preamble,
			LIMEN_JOB_ID: input.id,
			LIMEN_LABEL: input.label,
			LIMEN_CONTEXT_ROOT: input.root,
			LIMEN_ROLE: input.role,
			LIMEN_GROUP_ID: group,
			LIMEN_TEAM_ID: team,
			LIMEN_AGENT_NAME: agentName,
			LIMEN_HOSTED_START: "1",
			LIMEN_MODEL: input.model ?? "",
			LIMEN_PROVIDER: input.provider ?? "",
			LIMEN_THINKING: input.thinking ?? "",
			LIMEN_CONTINUE_FILE: input.continueFile ?? "",
			LIMEN_SETUP_KEEP: input.setup?.LIMEN_SETUP_KEEP ?? "",
			LIMEN_SETUP_PREPARE: input.setup?.LIMEN_SETUP_PREPARE ?? "",
		});
		await waitForHandshake(input.jobDir, supervisorPid, "hosted supervisor");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await finalizeJob(input.jobDir, "failed", `hosted start failed: ${message}`);
		throw error;
	}
}
async function planWorktree(input: {
	readonly root: string;
	readonly requestedPath: string;
	readonly branch: string;
	readonly review: boolean;
	readonly requestedBranch?: string;
	readonly repo?: string;
	readonly jobsRoot: string;
}): Promise<WorktreePlan> {
	const { root, requestedPath: path, branch } = input;
	if (input.review) {
		if (!input.requestedBranch) {
			throw new Error("--review requires --branch <candidate-branch>");
		}
		if (!branchExists(root, branch)) {
			throw new Error(`candidate branch ${branch} does not exist`);
		}
		return { kind: "detach", path, ref: branch };
	}
	if (!branchExists(root, branch)) {
		return { kind: "add-new", path, branch };
	}
	const existing = worktreeForBranch(root, branch);
	if (existing && resolve(existing.path) === resolve(root)) {
		throw new Error(
			`branch ${branch} is checked out in the primary worktree, so the job cannot get its own worktree; switch the primary worktree to another branch, or omit --branch`,
		);
	}
	if (await liveJobUsesBranch(input.jobsRoot, branch, input.repo)) {
		throw new Error(`branch ${branch} already has a live job`);
	}
	if (!existing) {
		return { kind: "add-branch", path, branch };
	}
	// A worktree a person or another tool made holds their work; a job there would write into it (F971).
	if (!(await jobOwnsWorktree(input.jobsRoot, existing.path))) {
		throw new Error(
			`branch ${branch} is checked out in ${existing.path}, which Limen did not make; use --review to read it detached`,
		);
	}
	return { kind: "reuse", path: existing.path, branch };
}
/** True when a job record's `worktree` file names `path`. */
async function jobOwnsWorktree(jobsRoot: string, path: string): Promise<boolean> {
	for (const entry of await readdir(jobsRoot, { withFileTypes: true })) {
		const worktree = entry.isDirectory() ? await text(`${jobsRoot}/${entry.name}/worktree`) : "";
		if (worktree && resolve(worktree) === resolve(path)) {
			return true;
		}
	}
	return false;
}
function executeWorktree(root: string, plan: WorktreePlan): string {
	if (plan.kind === "detach") {
		addDetachedWorktree(root, plan.path, plan.ref);
	}
	// A prune that decided before this job's record was published may have taken the reused worktree; restore it.
	if (plan.kind === "add-branch" || (plan.kind === "reuse" && !existsSync(plan.path))) {
		addBranchWorktree(root, plan.path, plan.branch);
	}
	if (plan.kind === "add-new") {
		addNewWorktree(root, plan.path, plan.branch);
	}
	return plan.path;
}
function claimsOwnerFacingLead(role: string | undefined): string | undefined {
	if (role === "coordinator" || role === "lead") {
		return "refusing spawn --role coordinator/lead: managed team coordinators come only from limen group start; the owner-facing lead is the interactive Herdr coordinator pane (LIMEN_COORDINATOR=1) with hook/group-peer.ts loaded (export LIMEN_PACKAGE to a package that ships group-peer, then reload that pane) — never limen spawn a substitute lead job";
	}
}

const SPAWN_FLAGS = {
	review: { type: "boolean" },
	tab: { type: "boolean" },
	detached: { type: "boolean" },
	branch: { type: "string" },
	repo: { type: "string" },
	label: { type: "string" },
	model: { type: "string" },
	provider: { type: "string" },
	thinking: { type: "string" },
	timeout: { type: "string" },
	"task-file": { type: "string" },
	prepare: { type: "string" },
	priority: { type: "string" },
	role: { type: "string" },
	engine: { type: "string" },
	base: { type: "string" },
	head: { type: "string" },
	extension: { type: "string", multiple: true },
} as const;

function parseSpawnArgs(args: readonly string[]): SpawnOptions {
	const { values, positionals } = parseFlags(args, SPAWN_FLAGS, {
		unknown: (word) => `unknown spawn option ${word}`,
		missing: (flag) => `${flag} requires a value`,
		repeated: (flag) =>
			flag === "--review" || flag === "--tab" || flag === "--detached"
				? undefined
				: `${flag} may be supplied only once`,
		// Every string flag but --extension takes a value that starts with `--`: `--label --tab` labels the job `--tab`.
		dashValues: [
			"branch",
			"repo",
			"label",
			"model",
			"provider",
			"thinking",
			"timeout",
			"task-file",
			"prepare",
			"priority",
			"role",
			"engine",
			"base",
			"head",
		],
	});
	const role = values.role?.trim();
	if (role !== undefined && !/^[a-z][a-z0-9-]*$/.test(role)) {
		throw new Error("--role must be a lowercase name");
	}
	const engine = values.engine?.trim();
	const timeoutMs = values.timeout === undefined ? undefined : parseDuration(values.timeout);
	const priority = parsePriority(values.priority);
	if (values.review && role) {
		throw new Error("--role and --review cannot be combined");
	}
	// Every `--` and every empty word is dropped from the task.
	const task = positionals.filter((word) => word !== "" && word !== "--");
	const label = spawnLabel(values, task);
	const taskFile = values["task-file"];
	const out: SpawnOptions = {
		task: taskFile ? "" : task.join(" "),
		extensions: values.extension ?? [],
		review: values.review ?? false,
		tab: values.tab ?? false,
		detached: values.detached ?? false,
		...(role ? { role } : {}),
		...(engine ? { engine } : {}),
		...(label ? { label } : {}),
		...(taskFile ? { taskFile } : {}),
		...(timeoutMs ? { timeoutMs } : {}),
		...(priority ? { priority } : {}),
	};
	for (const key of ["prepare", "branch", "base", "head", "repo", "model", "provider", "thinking"] as const) {
		const value = values[key];
		if (value) {
			out[key] = value;
		}
	}
	return out;
}
type SpawnTaskFlags = {
	readonly review?: boolean | undefined;
	readonly base?: string | undefined;
	readonly head?: string | undefined;
	readonly label?: string | undefined;
	readonly "task-file"?: string | undefined;
};
/** Check the task against its flags; the label, which positional words give with --task-file. */
function spawnLabel(values: SpawnTaskFlags, task: readonly string[]): string | undefined {
	if ((values.base || values.head) && !values.review) {
		throw new Error("--base and --head require --review");
	}
	const label = values.label === undefined ? undefined : normalizeLabel(values.label);
	// With --task-file the file is the task, so positional words can only be its title.
	if (values["task-file"] && task.length) {
		if (label) {
			throw new Error("with --task-file, give the title positionally or as --label, not both");
		}
		return normalizeLabel(task.join(" "));
	}
	if (!values["task-file"] && !task.join(" ").trim()) {
		throw new Error("spawn requires task text");
	}
	return label;
}
async function readSpawnTask(
	task: string,
	taskFile: string | undefined,
	cwd: string,
): Promise<{ text: string; bytes: Buffer; raw: boolean }> {
	const source = taskFile ?? (task === "-" ? "-" : undefined);
	if (!source) {
		if (/``| {2}/.test(task)) {
			console.log("warning: empty backticks or doubled spaces in the task; single-quote it or pass --task-file");
		}
		return { text: task, bytes: Buffer.from(task), raw: false };
	}
	const bytes = source === "-" ? readFileSync(0) : await readFile(resolve(cwd, source));
	const text = bytes.toString("utf8");
	if (!text.trim()) {
		throw new Error("spawn requires task text");
	}
	return { text, bytes, raw: true };
}
function probeVersion(command: string): Promise<string> {
	return new Promise((resolve) => {
		const child = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), 1_000);
		const done = (value: string) => {
			clearTimeout(timer);
			resolve(value);
		};
		child.stdout?.on("data", (chunk: Buffer | string) => (out += chunk));
		child
			.once("error", () => done(""))
			.once("close", (code) => done(code === 0 ? (out.trim().split("\n")[0] ?? "") : ""));
	});
}
export async function capturedVersions(profile: EngineProfile): Promise<string> {
	const herdr = herdrBinary();
	const hunk = hunkBinary();
	const version = (await probeVersion(engineBinary(profile) || profile.binaryDefault)) || "unavailable";
	const herdrVersion = herdr && (await probeVersion(herdr));
	const hunkVersion = hunk && (await probeVersion(hunk));
	return `${profile.id} ${version}\n${herdrVersion ? `herdr ${herdrVersion}\n` : ""}${hunkVersion ? `hunk ${hunkVersion}\n` : ""}`;
}
function workspaceTask(task: string, root: string, repo: string): string {
	let rewritten = task;
	for (const { pointer, path } of ticketPointers(task)) {
		if (path.startsWith("spec/")) {
			rewritten = rewritten.replace(pointer, pointer.replace(path, `${root}/${path}`));
		}
	}
	return `Repository: ${repo}. Work only in this repository.\n\n${rewritten}`;
}
export function normalizeLabel(value: string): string {
	const label = value.trim();
	if (!label || /[\r\n]/.test(label)) {
		throw new Error("--label must be one non-empty line");
	}
	return label;
}
export function currentNotificationSession(): string | undefined {
	const value = process.env.PI_SESSION_ID?.trim();
	if (value && !SESSION_ID.test(value)) {
		throw new Error("PI_SESSION_ID is not safe for notification routing");
	}
	return value || undefined;
}
/**
 * OMP does not export its session to tool commands, so a Herdr coordinator without a Pi session is woken on its pane.
 * `limen watch` and `steer --running` use the same route through `origin-pane`.
 */
export function herdrWakePane(notificationSession: string | undefined): string | undefined {
	const pane = process.env.HERDR_PANE_ID?.trim();
	if (notificationSession || process.env.HERDR_ENV !== "1" || !pane) {
		return undefined;
	}
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(pane)) {
		throw new Error("HERDR_PANE_ID is not safe for wake routing");
	}
	return pane;
}
async function liveJobUsesBranch(jobsRoot: string, branch: string, repo?: string): Promise<boolean> {
	for (const entry of await readdir(jobsRoot, { withFileTypes: true })) {
		const jobDir = `${jobsRoot}/${entry.name}`;
		if (
			entry.isDirectory() &&
			(await text(`${jobDir}/branch`)) === branch &&
			(!repo || (await text(`${jobDir}/repo`)) === repo) &&
			(await liveJob(jobDir))
		) {
			return true;
		}
	}
	return false;
}
async function lastLimenDetail(jobDir: string): Promise<string> {
	const line = (await text(`${jobDir}/log`)).split("\n").findLast((entry) => entry.startsWith("[limen ")) ?? "";
	const close = line.indexOf("] ");
	return close === -1 ? line : line.slice(close + 2);
}
const text = async (path: string): Promise<string> => (await readFile(path, "utf8").catch(() => "")).trim();
export async function waitForHandshake(jobDir: string, wrapperPid: number, owner = "detached wrapper"): Promise<void> {
	const deadline = Date.now() + handshakeMs();
	while (Date.now() < deadline) {
		if ((await text(`${jobDir}/state`)) !== "running" || (await text(`${jobDir}/pid`))) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, HANDSHAKE_POLL_MS));
	}
	signalProcessGroup(wrapperPid, "SIGTERM");
	if (!(await waitForProcessGroup(wrapperPid, 1_000))) {
		signalProcessGroup(wrapperPid, "SIGKILL");
		await waitForProcessGroup(wrapperPid, 1_000);
	}
	await finalizeJob(jobDir, "failed", `${owner} did not become ready`);
	throw new Error(`${owner} did not start; inspect the job record`);
}
