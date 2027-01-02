import { posix } from "node:path";
import { isAGuide, protectedGuide } from "../extension/guide-boundary.ts";
import { type Fields, fieldsOf, listOf, numberIn, textIn } from "../github/api-json.ts";
import { answeredLine } from "../github/guide-tasks.ts";
import { messageOf } from "./error-facts.ts";
import type { LessonPacket, ReportInThePacket } from "./lesson-pass.ts";

const OUTCOMES_THE_STRONGEST_FIRST = [
	"propose-knowledge-task",
	"owner-decision-required",
	"reuse-existing",
	"incomplete",
	"no-work",
] as const;
const OUTCOMES_THAT_A_LATER_PASS_READS_AGAIN: readonly LessonOutcome[] = ["reuse-existing", "incomplete"];
const RESULTS_OF_AN_EDIT = [
	{ result: "correct", leastTaken: 1, mostTaken: 1, puts: true },
	{ result: "consolidate", leastTaken: 1, mostTaken: 8, puts: true },
	{ result: "move", leastTaken: 1, mostTaken: 1, puts: true },
	{ result: "make-visible", leastTaken: 0, mostTaken: 1, puts: true },
	{ result: "retire", leastTaken: 1, mostTaken: 1, puts: false },
	{ result: "add", leastTaken: 0, mostTaken: 0, puts: true },
] as const;
const MOST_EDITS = 8;
const MOST_BYTES_OF_A_REASON = 1024;
const MOST_BYTES_OF_A_PASSAGE = 8192;
const LETTERS_THAT_NAME_A_PASSAGE = 60;
const WHAT = "the judgment";

type LessonOutcome = (typeof OUTCOMES_THE_STRONGEST_FIRST)[number];
type Passage = { readonly path: string; readonly text: string };
type Edit = {
	readonly result: (typeof RESULTS_OF_AN_EDIT)[number]["result"];
	readonly takes: readonly Passage[];
	readonly puts?: Passage;
	readonly because: string;
};
type Verdict = {
	readonly outcome: LessonOutcome;
	readonly because: string;
	readonly belongsTo?: string;
	readonly task?: number;
	readonly question?: string;
};
type Answer = Verdict & { readonly runs: readonly string[] };
type Evidence = Pick<ReportInThePacket, "run" | "issue" | "comment" | "change" | "gaps">;
type TextAt = (path: string) => string | undefined;
export type SettledLessons = {
	readonly kind: LessonOutcome;
	readonly items: readonly (Verdict & { readonly reports: readonly Evidence[] })[];
	readonly task?: ReturnType<typeof taskOf>;
	readonly record?: string;
};

function refuse(reason: string): never {
	throw new Error(reason);
}

function boundedText(fields: Fields, name: string, most = MOST_BYTES_OF_A_REASON): string {
	const text = textIn(fields, name, WHAT);
	if (text.trim() === "" || Buffer.byteLength(text) > most) {
		refuse(`The field "${name}" needs text of at most ${most} bytes.`);
	}
	return text;
}

function answerIn(value: unknown, packet: LessonPacket): Answer {
	const fields = fieldsOf(value, "an answer");
	const outcome = OUTCOMES_THE_STRONGEST_FIRST.find((known) => known === fields.outcome);
	if (!outcome) {
		return refuse(`An outcome is one of ${OUTCOMES_THE_STRONGEST_FIRST.join(", ")}.`);
	}
	const runs = listOf(fields.runs, "the runs of an answer").map(String);
	if (runs.length === 0) {
		refuse("An answer names no run.");
	}
	const answer = { outcome, runs, because: boundedText(fields, "because") };
	if (outcome === "owner-decision-required") {
		return { ...answer, question: boundedText(fields, "question") };
	}
	if (outcome === "reuse-existing") {
		const task = numberIn(fields, "task", WHAT);
		return packet.openTasks.some(({ number }) => number === task)
			? { ...answer, task }
			: refuse(`#${task} is no open knowledge task of the packet.`);
	}
	return fields.belongsTo === undefined ? answer : { ...answer, belongsTo: boundedText(fields, "belongsTo") };
}

function answersIn(fields: Fields, packet: LessonPacket): Answer[] {
	const answers = listOf(fields.answers, "the answers").map((value) => answerIn(value, packet));
	const answered = answers.flatMap(({ runs }) => runs).sort();
	const expected = packet.reports.map(({ run }) => run).sort();
	if (JSON.stringify(answered) !== JSON.stringify(expected)) {
		refuse(`Each run of the packet needs one answer. The packet holds ${expected.join(", ")}.`);
	}
	return answers;
}

function passageIn(value: unknown): Passage {
	const fields = fieldsOf(value, "a passage");
	const path = textIn(fields, "path", "a passage");
	const staysInside = posix.normalize(path) === path && !path.startsWith("/") && !path.startsWith("../");
	if (!isAGuide(path) || !staysInside) {
		refuse(`${JSON.stringify(path)} is no path of a Markdown file from the root of the repository.`);
	}
	return { path, text: boundedText(fields, "text", MOST_BYTES_OF_A_PASSAGE) };
}

function editIn(value: unknown): Edit {
	const fields = fieldsOf(value, "an edit");
	const known = RESULTS_OF_AN_EDIT.find(({ result }) => result === fields.result);
	if (!known) {
		return refuse(`The result of an edit is one of ${RESULTS_OF_AN_EDIT.map(({ result }) => result).join(", ")}.`);
	}
	const { result, leastTaken, mostTaken, puts } = known;
	const takes = listOf(fields.takes, "the passages that an edit takes").map(passageIn);
	if (takes.length < leastTaken || takes.length > mostTaken) {
		refuse(`The result "${result}" takes ${leastTaken} to ${mostTaken} passages, and this edit takes ${takes.length}.`);
	}
	if ((fields.puts !== undefined) !== puts) {
		refuse(`The result "${result}" ${puts ? "says" : "does not say"} where text goes, in the field "puts".`);
	}
	const because = boundedText(fields, "because");
	return { result, takes, ...(puts ? { puts: passageIn(fields.puts) } : {}), because };
}

const nameOf = (text: string) => JSON.stringify(text.slice(0, LETTERS_THAT_NAME_A_PASSAGE));

function withoutThePassages(path: string, edits: readonly Edit[], textAt: TextAt, current: string): string {
	const whole = textAt(path) ?? "";
	return edits
		.flatMap(({ takes }) => takes.filter((passage) => passage.path === path))
		.reduce((rest, { text }) => {
			const times = whole.split(text).length - 1;
			if (times !== 1) {
				refuse(`${path} at ${current} holds this passage ${times} times, not once: ${nameOf(text)}`);
			}
			return rest.includes(text)
				? rest.replace(text, () => "")
				: refuse(`Two edits take the same text: ${nameOf(text)}`);
		}, whole);
}

function taskOf(packet: LessonPacket, fields: Fields, answers: readonly Answer[], textAt: TextAt) {
	const { current, key } = packet;
	const change = fieldsOf(fields.change, "the change");
	const edits = listOf(change.edits, "the edits").map(editIn);
	if (edits.length === 0 || edits.length > MOST_EDITS) {
		refuse(`One change holds 1 to ${MOST_EDITS} edits.`);
	}
	const paths = [
		...new Set(edits.flatMap(({ takes, puts }) => [...takes, ...(puts ? [puts] : [])]).map((p) => p.path)),
	];
	const rest = new Map(paths.map((path) => [path, withoutThePassages(path, edits, textAt, current)]));
	const placed = edits.map(({ result, takes, puts, because }) => {
		const alreadyThere = puts !== undefined && rest.get(puts.path)?.includes(puts.text) === true;
		if (puts && alreadyThere && result !== "consolidate") {
			refuse(`${puts.path} at ${current} already holds this text: ${nameOf(puts.text)}`);
		}
		const lineOf = ({ path, text }: Passage) => textAt(path)?.split(text)[0]?.split("\n").length;
		return {
			result,
			because,
			takes: takes.map((passage) => ({ ...passage, line: lineOf(passage), history: `${current}:${passage.path}` })),
			...(puts ? { puts: { ...puts, alreadyThere, newPage: textAt(puts.path) === undefined } } : {}),
		};
	});
	const bytesOf = (texts: readonly string[]) => texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
	const added = placed.flatMap(({ puts }) => (puts && !puts.alreadyThere ? [puts.text] : []));
	const ownerFiles = packet.guides.filter(({ onlyTheOwnerMerges }) => onlyTheOwnerMerges).map(({ path }) => path);
	const runs = answers.filter(({ outcome }) => outcome === "propose-knowledge-task").flatMap((answer) => answer.runs);
	return {
		key,
		readAt: current,
		decision: boundedText(change, "decision"),
		check: boundedText(change, "check"),
		edits: placed,
		evidence: evidenceOf(packet, runs),
		onlyTheOwnerMerges: paths.filter((path) => protectedGuide(ownerFiles, path)),
		bytes: {
			before: bytesOf(paths.map((path) => textAt(path) ?? "")),
			after: bytesOf([...rest.values(), ...added]),
		},
	};
}

const evidenceOf = (packet: LessonPacket, runs: readonly string[]): Evidence[] =>
	packet.reports
		.filter(({ run }) => runs.includes(run))
		.map(({ run, issue, comment, change, gaps }) => ({ run, issue, comment, change, gaps }));

function settled(packet: LessonPacket, judgment: unknown, textAt: TextAt): SettledLessons {
	const fields = fieldsOf(judgment, WHAT);
	if (fields.key !== packet.key) {
		refuse("The judgment is for another packet. The lessons or the default branch changed: judge the new packet.");
	}
	const answers = answersIn(fields, packet);
	const kind =
		OUTCOMES_THE_STRONGEST_FIRST.find((known) => answers.some(({ outcome }) => outcome === known)) ?? "no-work";
	const proposes = kind === "propose-knowledge-task";
	if (proposes !== (fields.change !== undefined)) {
		refuse('A judgment holds a "change" when an answer is "propose-knowledge-task", and only then.');
	}
	const runs = answers
		.filter(({ outcome }) => !OUTCOMES_THAT_A_LATER_PASS_READS_AGAIN.includes(outcome))
		.flatMap((answer) => answer.runs)
		.sort();
	return {
		kind,
		items: answers.map(({ runs: ofTheAnswer, ...verdict }) => ({
			...verdict,
			reports: evidenceOf(packet, ofTheAnswer),
		})),
		...(proposes ? { task: taskOf(packet, fields, answers, textAt) } : {}),
		...(runs.length > 0 ? { record: answeredLine(packet.repository, { readAt: packet.current, runs }) } : {}),
	};
}

export function settleLessons(
	packet: LessonPacket,
	judgment: unknown,
	textAt: TextAt,
): SettledLessons | { readonly kind: "invalid"; readonly reason: string } {
	try {
		return settled(packet, judgment, textAt);
	} catch (error) {
		return { kind: "invalid", reason: messageOf(error) };
	}
}
