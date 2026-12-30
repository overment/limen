import { wireComplaints } from "./complain.ts";
import { wireEnding } from "./ending.ts";
import { readBoundary } from "./guide-boundary.ts";
import { openNotes } from "./notes.ts";
import { type RunOptions, runOptionsFrom } from "./options.ts";
import type { Pi } from "./pi-api.ts";
import { endAfterTheTeardownOfPrintMode } from "./process-end.ts";
import { openRunRecord } from "./record.ts";
import { wireSandbox } from "./sandbox.ts";
import { trackStatus } from "./status.ts";
import { showToolCallsOutsidePi } from "./tools-outside-pi.ts";

const ROLE_OF_AN_ANSWER_OF_THE_MODEL = "assistant";
const TOOL_OUTSIDE_PI_IN_THE_STATUS = "a tool outside Pi";

export function wireRun(pi: Pi, options: RunOptions, initialKnowledge?: string): void {
	const record = openRunRecord(options.recordDir);
	const status = trackStatus(record, options.role);
	const { role, attended, checkouts } = options;
	const ending = wireEnding(pi, {
		role,
		attended,
		record,
		status,
		checkouts,
		boundary: readBoundary(options.recordDir),
	});

	if (initialKnowledge) {
		let pending = true;
		pi.on("before_agent_start", () => {
			if (!pending) {
				return undefined;
			}
			pending = false;
			return { message: { customType: "limen-knowledge", content: initialKnowledge, display: false } };
		});
	}
	pi.on("session_start", () => status.starting());
	pi.on("agent_start", () => status.working());
	pi.on("tool_execution_start", (event) => status.working(event.toolName));
	showToolCallsOutsidePi(pi, () => status.working(TOOL_OUTSIDE_PI_IN_THE_STATUS));
	pi.on("agent_settled", () => status.waiting());
	const open = () => status.phase() === "open";
	wireComplaints(pi, record, open);
	const notes = openNotes(record, open);
	pi.on("tool_result", notes.attachTo);
	pi.on("message_start", (event) => {
		if (event.message?.role === ROLE_OF_AN_ANSWER_OF_THE_MODEL) {
			ending.theModelAnswers();
			notes.theModelAnswers();
		}
	});
	pi.on("agent_before_settle", (event) => notes.beforeTheTurnSettles(event) ?? ending.askOnceForFinish(event));
	const endPrintMode = endAfterTheTeardownOfPrintMode(record, options.endTheProcess, options.teardownOfPrintModeMs);
	pi.on("session_shutdown", endPrintMode);
}

export default async function wireRunFromEnvironment(pi: Pi): Promise<void> {
	const options = runOptionsFrom(process.env, process.cwd());
	if (options) {
		const initialKnowledge = await wireSandbox(pi, options);
		wireRun(pi, options, initialKnowledge);
	}
}
