import * as fs from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const home = () => process.env.LIMEN_HOME || homedir();
/** The seat's own folder: one per machine, shared by every plant. */
export const seatDir = () => join(home(), ".limen");
export const projectsFile = () => join(seatDir(), "projects");
const listedProjects = () => [...new Set(read(projectsFile()).split(/\r?\n/).filter(Boolean))];
/** The plants on this seat's list; a job folder an older Limen listed is not one, and the next write drops it. */
export const registeredProjects = () => plantsOnly(listedProjects());
/** Writes the seat's list as `update` returns it, without job folders. */
export function updateRegisteredProjects(
	update: (projects: readonly string[]) => readonly string[],
): readonly string[] {
	return withSeatLock(projectsFile(), () => {
		const before = listedProjects(),
			after = plantsOnly([...new Set(update(before))]);
		if (before.length === after.length && before.every((project, index) => project === after[index])) {
			return before;
		}
		const path = projectsFile(),
			temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
		try {
			fs.writeFileSync(temporary, after.length ? `${after.join("\n")}\n` : "", { flag: "wx" });
			fs.renameSync(temporary, path);
		} finally {
			fs.rmSync(temporary, { force: true });
		}
		return after;
	});
}
const plantsOnly = (projects: readonly string[]) => projects.filter((path) => !jobFolderPlant(path, projects));
/**
 * The plant a job folder belongs to, or undefined for a checkout that is a plant of its own. A job folder is a checkout
 * a job record names as its worktree, in the folder where Limen puts it (`.<repo>-limen-worktrees/<id>` beside the
 * repository, whose plant is that repository or its workspace), or a linked Git worktree of one of `projects`.
 */
export function jobFolderPlant(path: string, projects: readonly string[]): string | undefined {
	const parent = dirname(path);
	const repository = /^\.(.+)-limen-worktrees$/.exec(basename(parent))?.[1];
	for (const plant of repository ? [join(dirname(parent), repository), dirname(parent)] : []) {
		const recorded = read(join(plant, ".limen", "jobs", basename(path), "worktree")).trim();
		if (recorded && resolve(recorded) === resolve(path)) {
			return plant;
		}
	}
	// A linked worktree's `.git` file names `<main>/.git/worktrees/<name>`.
	const linked = /^gitdir:\s*(.+)$/m.exec(read(join(path, ".git")))?.[1]?.trim();
	const common = linked ? resolve(path, linked, "..", "..") : "";
	const main = basename(common) === ".git" ? dirname(common) : "";
	return main && projects.includes(main) ? main : undefined;
}
function read(path: string): string {
	try {
		return fs.readFileSync(path, "utf8");
	} catch {
		return "";
	}
}
export async function registerProject(root: string): Promise<void> {
	const project = resolve(root);
	updateRegisteredProjects((projects) => (projects.includes(project) ? projects : [...projects, project]));
}
export async function installSeatSweep(): Promise<void> {
	const path = join(home(), "Library", "LaunchAgents", "limen-sweep.plist");
	const values = [process.execPath, join(PACKAGE_ROOT, "bin", "limen"), "sweep"]
		.map((value) => `<string>${xml(value)}</string>`)
		.join("");
	const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>works.earendil.limen-sweep</string><key>ProgramArguments</key><array>${values}</array><key>StartInterval</key><integer>60</integer></dict></plist>\n`;
	fs.mkdirSync(dirname(path), { recursive: true });
	fs.writeFileSync(path, plist);
	console.log(
		`wrote ${path}\nnode ${process.execPath}\nlimen ${join(PACKAGE_ROOT, "bin", "limen")}\nMoving this checkout requires running limen sweep --install again.`,
	);
}
export async function uninstallSeatSweep(): Promise<void> {
	const path = join(home(), "Library", "LaunchAgents", "limen-sweep.plist");
	fs.rmSync(path, { force: true });
	console.log(`removed ${path}`);
}
/** Runs `action` while this process holds `<path>.lock`; a lock whose owner is gone is reclaimed. */
export function withSeatLock<T>(path: string, action: () => T): T {
	const lock = `${path}.lock`;
	const reclaimer = `${process.pid}.${Date.now()}`;
	const deadline = Date.now() + 10_000;
	fs.mkdirSync(dirname(path), { recursive: true });
	while (true) {
		try {
			fs.mkdirSync(lock);
			fs.writeFileSync(join(lock, "owner"), `${process.pid}\n`);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
			if (removeAbandonedLock(lock, reclaimer)) {
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`timed out locking ${path}`);
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	let value: T;
	try {
		value = action();
	} catch (error) {
		// The action's error is the one the caller needs. A failed release must not replace it; the lock owner is
		// this process, so the next caller reclaims the lock once this process exits.
		try {
			releaseSeatLock(lock, reclaimer);
		} catch {
			// The action's error follows.
		}
		throw error;
	}
	// A lock that stays in place blocks every later caller, so a failed release fails this call.
	releaseSeatLock(lock, reclaimer);
	return value;
}
function releaseSeatLock(lock: string, reclaimer: string): void {
	const released = `${lock}.released.${reclaimer}`;
	try {
		fs.renameSync(lock, released);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
	fs.rmSync(released, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
}
function removeAbandonedLock(lock: string, reclaimer: string): boolean {
	let claim = "";
	try {
		const identity = fs.statSync(lock),
			ownerText = fs.existsSync(join(lock, "owner")) ? fs.readFileSync(join(lock, "owner"), "utf8").trim() : "",
			owner = Number(ownerText);
		if (owner > 0) {
			try {
				process.kill(owner, 0);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
					return false;
				}
			}
		} else if (Date.now() - identity.mtimeMs < 5_000) {
			return false;
		}
		const claimPath = `${lock}.reclaimer.${identity.dev}.${identity.ino}`;
		try {
			fs.writeFileSync(claimPath, reclaimer, { flag: "wx" });
			claim = claimPath;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
			return false;
		}
		const claimedIdentity = fs.statSync(lock),
			claimedOwner = fs.existsSync(join(lock, "owner")) ? fs.readFileSync(join(lock, "owner"), "utf8").trim() : "";
		if (claimedIdentity.dev !== identity.dev || claimedIdentity.ino !== identity.ino || claimedOwner !== ownerText) {
			return false;
		}
		const abandoned = `${lock}.abandoned.${reclaimer}`;
		fs.renameSync(lock, abandoned);
		fs.rmSync(abandoned, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return true;
		}
		throw error;
	} finally {
		if (claim) {
			fs.rmSync(claim, { force: true });
		}
	}
}
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
