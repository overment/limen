import { COMMAND_NAME } from "../../host/command-name.ts";
import { type SetupFacts, setupPreview } from "../../machine/setup/preview.ts";
import { say, type Terminal, write, writeHanging } from "../terminal.ts";

const NEXT = {
	tools: "Check the tools in step 1. Never overwrite an existing installation.",
	apps: "Locate your builder and reviewer Apps. See docs/github-apps.md before filling a missing role.",
	repository: "Confirm both installations before the repository preview in step 3.",
	checks: `Check slot limit, place and model against docs/reference.md before live checks with ${COMMAND_NAME} doctor.`,
	repair: "Check the files against docs/reference.md and docs/github-apps.md. Do not overwrite them.",
};

const APP_ENTRIES = {
	absent: "absent",
	invalid: "invalid",
	unknown: "unknown",
	empty: "incomplete (no roles)",
	"missing-builder": "incomplete (missing builder)",
	"missing-reviewer": "incomplete (missing reviewer)",
	present: "present",
};

function firstRun(terminal: Terminal, sandbox: string, fresh: boolean) {
	const apps = fresh ? `Personal account: ${COMMAND_NAME} apps create --owner LOGIN` : "Check your existing Apps.";
	const steps = [
		`Check Node 24+, Git, gh login, Pi and ${sandbox} on a fresh account.\n` +
			`Verify the installation with ${COMMAND_NAME} version. See docs/getting-started.md.`,
		`See docs/github-apps.md. ${apps}\nInstall your own builder and reviewer Apps only on a private test repo.`,
		`Preview: ${COMMAND_NAME} repo add OWNER/REPO --review always --merge owner\n` +
			"Only add --yes after inspection. Review and merge the setup PR yourself.",
		"Confirm independent review and owner merge on the default branch.\n" +
			"Choose one slot (limits.mostRunsAtOneTime: 1) and one place, e.g. desk.\n" +
			"Editing the configuration does not create run:desk on GitHub.\n" +
			`Preview missing labels: ${COMMAND_NAME} repo add OWNER/REPO --no-prepare\n` +
			"--no-prepare skips another setup PR.\n" +
			"Inspect the plan. Repeat with --yes only if it lists missing labels.",
		`Run ${COMMAND_NAME} doctor. The model check and real runs may cost money.\n` +
			`If you accept, run ${COMMAND_NAME} doctor --engine and check for an engine pass.`,
		`Run ${COMMAND_NAME} watch in the foreground. For desk, label a test issue review\n` +
			"then run:desk. Check the review and merge yourself before any service.",
	];
	write(terminal);
	say(terminal, "First run only. Keep the watch stopped through step 5.");
	for (const [index, text] of steps.entries()) {
		writeHanging(terminal, `${index + 1}. `, 3, text);
	}
}

export async function setupCommand(terminal: Terminal, facts: SetupFacts): Promise<number> {
	const preview = await setupPreview(facts);
	say(terminal, "Setup preview: offline, read only. This is not a readiness check.");
	if (preview.next === "unsupported") {
		say(terminal, "Unsupported platform. Next: use macOS or Linux with a sandbox.");
		return 1;
	}
	const { machine, apps, sandbox, next } = preview;
	say(terminal, `Machine configuration: ${machine}. App entries: ${APP_ENTRIES[apps]}.`);
	say(terminal, "Unknown: network, App installations, sandbox, repository policy, model, tools.");
	say(terminal, `Next: ${NEXT[next]}`);
	if (next === "repair") {
		return 1;
	}
	if (machine === "absent") {
		firstRun(terminal, sandbox === "bwrap" ? "bubblewrap" : sandbox, next === "tools");
	}
	return 0;
}
