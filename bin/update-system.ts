import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const options = {
	user: { type: "string" },
	unit: { type: "string" },
	pin: { type: "string", multiple: true },
	public: { type: "boolean" },
	yes: { type: "boolean" },
} as const;

export function systemPlan(args: readonly string[]) {
	const { values } = parseArgs({ args: [...args], options });
	const { unit, user, pin } = values;
	const [, repository, commit] = /^([a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+)@([0-9a-f]{40})$/.exec(pin?.[0] ?? "") ?? [];
	if (!user || user === "root" || !/^[a-z_][a-z0-9_-]*$/.test(user)) {
		throw new Error("Name the unprivileged worker account with --user.");
	}
	if (!unit || !/^(?:[\w:.-]|\\x[0-9a-fA-F]{2}|@)+\.service$/.test(unit)) {
		throw new Error("Name one system service with --unit NAME.service.");
	}
	if (!repository || !commit || pin?.length !== 1) {
		throw new Error("Use --pin owner/name@SHA with the full lowercase main commit.");
	}
	return { user, unit, pin: { repository, commit }, yes: values.yes, anonymous: values.public };
}

function systemctl(argv: readonly string[]) {
	const result = spawnSync("/usr/bin/systemctl", ["--system", ...argv], { encoding: "utf8", timeout: 120_000 });
	if (result.status !== 0) {
		throw new Error(`systemctl ${argv[0]} failed: ${result.error?.message ?? result.stderr}`);
	}
	return result.stdout;
}

export function serviceControl(plan: ReturnType<typeof systemPlan>, run = systemctl) {
	const { unit, user } = plan;
	const allowed = plan.yes ? ["stop", "start", "stop", "start"] : [];
	return (request: string) => {
		const fields = run(["show", "--property=User,MainPID,ActiveState", "--", unit]).split("\n");
		if (!fields.includes(`User=${user}`)) {
			throw new Error(`${unit} does not run as ${user}.`);
		}
		if (request === "status") {
			const pid = Number(fields.find((line) => line.startsWith("MainPID="))?.slice("MainPID=".length));
			if (Number.isSafeInteger(pid) && pid > 0 && fields.includes("ActiveState=active")) {
				return pid;
			}
			if (pid === 0 && fields.some((line) => ["ActiveState=inactive", "ActiveState=failed"].includes(line))) {
				return 0;
			}
			throw new Error(`Cannot verify the state of ${unit}.`);
		}
		const next = allowed[0];
		if (request !== next) {
			throw new Error(`Unexpected operation on ${unit}.`);
		}
		allowed.shift();
		run([next, "--", unit]);
		return 0;
	};
}

function runAsWorker(binary: string, argv: string[], env: NodeJS.ProcessEnv) {
	return spawn(binary, argv, { cwd: "/", env, detached: true, stdio: ["pipe", "pipe", "inherit"] });
}

export async function administer(args: string[], runuser = runAsWorker, run = systemctl) {
	const plan = systemPlan(args);
	const control = serviceControl(plan, run);
	const node = process.execPath;
	const worker = join(import.meta.dirname, "update-worker.ts");
	const child = runuser("/usr/sbin/runuser", ["-u", plan.user, "--", node, worker, ...args], {
		PATH: `${dirname(node)}:/usr/bin:/bin`,
	});
	const cancel = () => child.stdin.write("cancel\n");
	const requests = createInterface({ input: child.stdout });
	requests.on("line", (request) => {
		try {
			child.stdin.write(`${control(request)}\n`);
		} catch (error) {
			console.error(error instanceof Error ? error.message : error);
			child.stdin.write("failed\n");
		}
	});
	child.stdin.on("error", (error) => console.error(error.message));
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	try {
		const [code] = await once(child, "close");
		return typeof code === "number" ? code : 1;
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
		requests.close();
	}
}

if (process.argv[1] === import.meta.filename) {
	try {
		process.exitCode = await administer(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
