import { type Fields, oneObjectOrItsFault } from "../github/api-json.ts";

const KINDS_BY_PRIORITY = ["tests", "waiting", "otherCommands", "thinkingAndWriting"] as const;
export type Kind = (typeof KINDS_BY_PRIORITY)[number];
export type TimeByKind = Readonly<Record<Kind, number>>;
export type Window = { readonly from: number; readonly until: number };
type Interval = Window & { readonly kind: Kind };
type JobNumber = { readonly job: number };
type Call = { readonly from: number; readonly kind: Kind | JobNumber; readonly startsAJob: boolean };
type FinishedCall = Pick<Call, "from" | "kind"> & { readonly until: number };

const RUNNERS =
	"npm|pnpm|yarn|bun|deno|make|just|task|cargo|go|dotnet|swift|mix|rake|mvnw?|gradlew?|xcodebuild|bazel|composer|poetry|uv|tox|nox";
const TEST_PROGRAMS = "pytest|py\\.test|unittest|vitest|jest|mocha|playwright|rspec|phpunit|ctest|tsc";
const REST_OF_ONE_COMMAND = "[^\\n;&|]*";
export const GENERAL_TEST_PATTERN = [
	`\\b(?:${RUNNERS})\\b${REST_OF_ONE_COMMAND}\\b(?:tests?|(?:type)?check|lint|verify)\\b`,
	`\\bnode\\b${REST_OF_ONE_COMMAND}\\s--test\\b`,
	`\\b(?:${TEST_PROGRAMS})\\b`,
].join("|");
const ONLY_WAITS = /\bsleep\s+\S|\bgh\s[^\n;&|]*\bwatch\b/;
const JOB_THAT_A_RESULT_NAMES = /^Job (\d+) /;

const objectIn = (value: unknown): Fields => (typeof value === "object" && value !== null ? { ...value } : {});
const itemsIn = (value: unknown) => (Array.isArray(value) ? value.map(objectIn) : []);

function kindOfCommand(command: unknown, tests: RegExp): Kind {
	const text = typeof command === "string" ? command : "";
	if (tests.test(text)) {
		return "tests";
	}
	return ONLY_WAITS.test(text) ? "waiting" : "otherCommands";
}

function callOf({ name, arguments: given }: Fields, from: number, tests: RegExp): Call {
	const { action, command, job } = objectIn(given);
	const startsAJob = name === "job" && action === "start";
	if (name === "bash" || startsAJob) {
		return { from, kind: kindOfCommand(command, tests), startsAJob };
	}
	if (name === "job") {
		return { from, kind: typeof job === "number" ? { job } : "waiting", startsAJob };
	}
	return { from, kind: "otherCommands", startsAJob };
}

export function openSession(tests: RegExp) {
	const calls = new Map<unknown, Call>();
	const finished: FinishedCall[] = [];
	const kindOfJob = new Map<number, Kind>();
	let from = Number.POSITIVE_INFINITY;
	let until = Number.NEGATIVE_INFINITY;
	let faults = 0;

	function finish({ toolCallId, content }: Fields, at: number) {
		const call = calls.get(toolCallId);
		if (!call) {
			faults++;
			return;
		}
		calls.delete(toolCallId);
		finished.push({ from: call.from, until: at, kind: call.kind });
		const [, job] = JOB_THAT_A_RESULT_NAMES.exec(String(itemsIn(content)[0]?.text ?? "")) ?? [];
		if (call.startsAJob && job && typeof call.kind === "string") {
			kindOfJob.set(Number(job), call.kind);
		}
	}

	return {
		read(line: string) {
			const row = oneObjectOrItsFault(line);
			const at = typeof row === "string" ? Number.NaN : Date.parse(String(row.timestamp));
			if (typeof row === "string" || Number.isNaN(at)) {
				faults++;
				return;
			}
			from = Math.min(from, at);
			until = Math.max(until, at);
			const message = objectIn(row.message);
			if (message.role === "toolResult") {
				finish(message, at);
			}
			if (message.role === "assistant") {
				for (const item of itemsIn(message.content).filter(({ type }) => type === "toolCall")) {
					calls.set(item.id, callOf(item, at, tests));
				}
			}
		},
		close() {
			if (from > until) {
				return undefined;
			}
			const unanswered = [...calls.values()].map((call) => ({ from: call.from, until, kind: call.kind }));
			const intervals = [...finished, ...unanswered].map(({ kind, ...time }): Interval => {
				return { ...time, kind: typeof kind === "string" ? kind : (kindOfJob.get(kind.job) ?? "waiting") };
			});
			const whole: Interval = { from, until, kind: "thinkingAndWriting" };
			return { from, until, intervals: [whole, ...intervals], incomplete: faults > 0 || unanswered.length > 0 };
		},
	};
}

export type SessionTime = NonNullable<ReturnType<ReturnType<typeof openSession>["close"]>>;

export function timeByKind(intervals: readonly Interval[], window: Window): TimeByKind {
	const inside = intervals
		.map(({ kind, from, until }) => ({ kind, from: Math.max(from, window.from), until: Math.min(until, window.until) }))
		.filter(({ from, until }) => from < until);
	const edges = inside
		.flatMap(({ kind, from, until }) => [
			{ kind, at: from, change: 1 },
			{ kind, at: until, change: -1 },
		])
		.sort((a, b) => a.at - b.at);
	const running = { tests: 0, waiting: 0, otherCommands: 0, thinkingAndWriting: 0 };
	const time = { ...running };
	let since = 0;
	for (const { kind, at, change } of edges) {
		const counted = KINDS_BY_PRIORITY.find((candidate) => running[candidate] > 0);
		if (counted) {
			time[counted] += at - since;
		}
		since = at;
		running[kind] += change;
	}
	return time;
}
