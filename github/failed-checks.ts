import { hash } from "node:crypto";
import { messageOf } from "../host/error-facts.ts";
import { type Exec, firstLineOf, succeeded } from "../host/exec.ts";
import type { FailedCheck, FailedChecks } from "../loop/world.ts";
import { fieldsOf, listOf, parseJson, textOrEmpty } from "./api-json.ts";
import type { CheckOnACommit } from "./checks.ts";
import { oneLine } from "./documents.ts";
import { withoutSecrets } from "./without-secrets.ts";

const CONCLUSIONS_THAT_NO_CHANGE_TO_THE_CODE_FIXES = ["cancelled", "timed_out"];
const WHAT_GITHUB_SAYS_OF_A_JOB_THAT_IT_DID_NOT_START_OR_THAT_IT_ENDED: readonly RegExp[] = [
	/^The job was not started because /,
	/^The job (?:running on runner .+ )?has exceeded the maximum execution time of /,
	/^The operation was canceled\.$/,
];
const LEVEL_OF_A_FAILURE = "failure";
const PATH_OF_AN_ANNOTATION_OF_THE_WHOLE_JOB = ".github";
const ANNOTATIONS_READ_OF_ONE_CHECK = 50;
const MOST_MS_OF_A_READ_OF_ANNOTATIONS = 10_000;
const MOST_LINES_OF_ONE_CHECK = 3;
const MOST_CHARACTERS_OF_A_LINE = 240;
export const MOST_CHARACTERS_OF_A_NAME = 120;
const MOST_CHECKS_WITH_WORDS = 10;
const HEX_DIGITS_OF_A_KEY = 12;
const NAME_OF_A_CHECK_THAT_HAS_NONE = "a check with no name";
const NO_WORDS_AT_ALL = "GitHub holds no annotation of it";
const NOT_READ_BECAUSE_THERE_ARE_SO_MANY = `code reads the annotations of ${MOST_CHECKS_WITH_WORDS} failed checks`;

type Annotation = { readonly level: string; readonly message: string; readonly where: string };
type Words = Pick<FailedCheck, "outsideTheCode" | "words" | "whyNoWords">;
type Clean = (text: string, most?: number) => string;

export function cleanWith(secrets: readonly string[]): Clean {
	return (text, most = MOST_CHARACTERS_OF_A_LINE) => {
		const letters = [...oneLine(withoutSecrets(text, secrets).replaceAll(/\p{Cc}/gu, " "))];
		return letters.length > most ? `${letters.slice(0, most).join("").trimEnd()}…` : letters.join("");
	};
}

function annotationOf(value: unknown): Annotation {
	const fields = fieldsOf(value, "an annotation");
	const path = textOrEmpty(fields, "path");
	const line = typeof fields.start_line === "number" ? `:${fields.start_line}` : "";
	return {
		level: textOrEmpty(fields, "annotation_level"),
		message: textOrEmpty(fields, "message").trim() || textOrEmpty(fields, "title").trim(),
		where: path && path !== PATH_OF_AN_ANNOTATION_OF_THE_WHOLE_JOB ? `${path}${line}: ` : "",
	};
}

function annotationsOf(gh: Exec, repository: string, checkRun: number): Annotation[] {
	const path = `repos/${repository}/check-runs/${checkRun}/annotations?per_page=${ANNOTATIONS_READ_OF_ONE_CHECK}`;
	const what = `the annotations of the check run ${checkRun}`;
	const answer = succeeded(
		gh({ argv: ["api", path], timeoutMs: MOST_MS_OF_A_READ_OF_ANNOTATIONS }),
		`the read of ${what}`,
	);
	return listOf(parseJson(answer, what), what)
		.map(annotationOf)
		.filter(({ message }) => message);
}

const saysThatTheCodeDidNotFailIt = ({ message }: Annotation) =>
	WHAT_GITHUB_SAYS_OF_A_JOB_THAT_IT_DID_NOT_START_OR_THAT_IT_ENDED.some((known) => known.test(oneLine(message)));

const endedByItsConclusion = (check: CheckOnACommit) =>
	check.checkRun !== undefined && CONCLUSIONS_THAT_NO_CHANGE_TO_THE_CODE_FIXES.includes(check.conclusion);

function wordsOfItsOutput(check: CheckOnACommit, clean: Clean): Words {
	const summary = clean(check.summary);
	const outsideTheCode = endedByItsConclusion(check);
	return summary ? { outsideTheCode, words: [summary] } : { outsideTheCode, words: [], whyNoWords: NO_WORDS_AT_ALL };
}

function wordsOf(gh: Exec, repository: string, check: CheckOnACommit, clean: Clean): Words {
	if (check.checkRun === undefined) {
		return wordsOfItsOutput(check, clean);
	}
	let annotations: Annotation[];
	try {
		annotations = annotationsOf(gh, repository, check.checkRun);
	} catch (error) {
		const whyNoWords = `code could not read its annotations (${clean(firstLineOf(messageOf(error)))})`;
		return { outsideTheCode: endedByItsConclusion(check), words: [], whyNoWords };
	}
	const failures = annotations.filter(({ level }) => level === LEVEL_OF_A_FAILURE);
	const told = failures.length > 0 ? failures : annotations;
	if (told.length === 0) {
		return wordsOfItsOutput(check, clean);
	}
	const gitHubSaysSo = failures.length > 0 && failures.every(saysThatTheCodeDidNotFailIt);
	const words = told.slice(0, MOST_LINES_OF_ONE_CHECK).map(({ where, message }) => clean(`${where}${message}`));
	return { outsideTheCode: endedByItsConclusion(check) || gitHubSaysSo, words };
}

const keyOf = (check: CheckOnACommit) => hash("sha256", check.name).slice(0, HEX_DIGITS_OF_A_KEY);

const saysWhyThisOneFailed = (check: CheckOnACommit) => (before: FailedCheck) =>
	check.checkRun !== undefined &&
	before.checkRun === check.checkRun &&
	before.conclusion === check.conclusion &&
	before.words.length > 0;

type Source = {
	readonly gh: Exec;
	readonly repository: string;
	readonly secrets: readonly string[];
	readonly readBefore?: readonly FailedCheck[];
};

export function failedChecksOf(source: Source, checks: readonly CheckOnACommit[]): FailedChecks {
	const { gh, repository, secrets, readBefore = [] } = source;
	const clean = cleanWith(secrets);
	const found: FailedCheck[] = [];
	for (const check of checks.filter(({ verdict }) => verdict === "failed")) {
		const before = readBefore.find(saysWhyThisOneFailed(check));
		const theCodeCanBeAtFault = found.some(({ outsideTheCode }) => !outsideTheCode);
		const itsWordsDecideNothing = theCodeCanBeAtFault || endedByItsConclusion(check);
		const notRead = itsWordsDecideNothing && found.length >= MOST_CHECKS_WITH_WORDS;
		const unread = { outsideTheCode: endedByItsConclusion(check), words: [] };
		const words: Words = notRead
			? { ...unread, whyNoWords: NOT_READ_BECAUSE_THERE_ARE_SO_MANY }
			: (before ?? wordsOf(gh, repository, check, clean));
		found.push({
			key: keyOf(check),
			name: clean(check.name, MOST_CHARACTERS_OF_A_NAME) || NAME_OF_A_CHECK_THAT_HAS_NONE,
			conclusion: clean(check.conclusion),
			link: check.link,
			...(check.checkRun === undefined ? {} : { checkRun: check.checkRun }),
			outsideTheCode: words.outsideTheCode,
			words: words.words,
			...(words.whyNoWords === undefined ? {} : { whyNoWords: words.whyNoWords }),
		});
	}
	return { checks: found, othersRun: checks.some(stillRuns) };
}

const STATUS_OF_A_CHECK_THAT_WAITS_FOR_A_PERSON = "waiting";

const stillRuns = ({ verdict, status }: CheckOnACommit) =>
	verdict === "pending" && status !== STATUS_OF_A_CHECK_THAT_WAITS_FOR_A_PERSON;
