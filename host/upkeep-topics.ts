import { isAGuide } from "../extension/guide-boundary.ts";
import { isFreeText } from "../extension/knowledge-proposal.ts";
import { isProjectSkill } from "../extension/skills.ts";
import {
	commitNamed,
	fileNamed,
	inlineCode,
	oneLine,
	pullRequestNamed,
	renderDocument,
	shortTitle,
} from "../github/documents.ts";
import { inertAfterALabel, inertText } from "../github/inert-text.ts";
import { FACTS_OF_AN_UPKEEP_ISSUE as LINES, type TemplateFiles } from "../github/templates.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import type { FileOfAReport } from "./lesson-files.ts";
import type { LessonPacket, LessonPass, ReportInThePacket } from "./lesson-pass.ts";

export const TOPIC_OF_THE_MAIN_GUIDES = "main guides";
const LONGEST_TITLE = 72;
const MOST_REPORTS_IN_ONE_ISSUE = 12;
const MOST_BYTES_OF_THE_REPORTS = 40 * 1024;
const MOST_FILES_OF_A_REPORT = 8;

export type UpkeepDraft = {
	readonly topic: string;
	readonly title: string;
	readonly body: string;
	readonly readAt: string;
	readonly runs: readonly string[];
};
type Topic = { readonly topic: string; readonly reports: readonly ReportInThePacket[] };

const isAMainGuideOf = (packet: LessonPacket) => {
	const main = packet.guides.filter(({ onlyTheOwnerMerges }) => onlyTheOwnerMerges).map(({ path }) => path);
	return (path: string) => main.includes(path);
};

function guidesNamedBy({ names }: ReportInThePacket, packet: LessonPacket): string[] {
	const guides = new Set(packet.guides.map(({ path }) => path));
	return names.map(({ path }) => path).filter((path) => isAGuide(path) && guides.has(path));
}

function topicOf(report: ReportInThePacket, packet: LessonPacket, namedTimes: ReadonlyMap<string, number>): string {
	const named = guidesNamedBy(report, packet);
	if (named.length === 0 || named.some(isAMainGuideOf(packet))) {
		return TOPIC_OF_THE_MAIN_GUIDES;
	}
	const times = (path: string) => namedTimes.get(path) ?? 0;
	return named.sort((a, b) => times(b) - times(a) || a.localeCompare(b))[0] ?? TOPIC_OF_THE_MAIN_GUIDES;
}

function countOfEachGuide(packet: LessonPacket): ReadonlyMap<string, number> {
	const named = packet.reports.flatMap((report) => guidesNamedBy(report, packet));
	return new Map([...Map.groupBy(named, (path) => path)].map(([path, times]) => [path, times.length]));
}

const theMainGuidesFirst = (a: Topic, b: Topic) =>
	Number(b.topic === TOPIC_OF_THE_MAIN_GUIDES) - Number(a.topic === TOPIC_OF_THE_MAIN_GUIDES) ||
	b.reports.length - a.reports.length ||
	a.topic.localeCompare(b.topic);

const aLessonFirst = (a: ReportInThePacket, b: ReportInThePacket) =>
	Number(b.untrusted.lesson !== undefined) - Number(a.untrusted.lesson !== undefined);

export function topicsIn(packet: LessonPacket): Topic[] {
	const namedTimes = countOfEachGuide(packet);
	return [...Map.groupBy(packet.reports, (report) => topicOf(report, packet, namedTimes))]
		.map(([topic, reports]) => ({ topic, reports: reports.toSorted(aLessonFirst) }))
		.sort(theMainGuidesFirst);
}

const STATES_WITH_NO_FILE_TO_LINK: readonly FileOfAReport["now"][] = ["removed", "absent", "unknown"];
const asWords = (state: string) => state.replaceAll("-", " ");

function fileLine({ path, onTheBranch, inTheMerge, now, laterCommits }: FileOfAReport, packet: LessonPacket): string {
	const later = laterCommits === "unknown" ? [] : laterCommits;
	const [newest] = later;
	const since = newest
		? ` Newest change since: ${commitNamed(packet.repository, newest.commit)} ${inertAfterALabel(oneLine(newest.subject))}`
		: "";
	const branch = `on the branch ${asWords(onTheBranch)}, in the merge ${asWords(inTheMerge)}`;
	const isThereNow = !STATES_WITH_NO_FILE_TO_LINK.includes(now);
	const name = isThereNow ? fileNamed(packet.repository, packet.current, path) : inlineCode(path);
	return `- ${name}: ${asWords(now)} (${branch}).${since}`;
}

function filesOf({ names }: ReportInThePacket, packet: LessonPacket): string {
	const guidesFirst = names.toSorted((a, b) => Number(isAGuide(b.path)) - Number(isAGuide(a.path)));
	const listed = guidesFirst.slice(0, MOST_FILES_OF_A_REPORT);
	const more = names.length > listed.length ? [`- and ${names.length - listed.length} more files`] : [];
	const lines = [...listed.map((file) => fileLine(file, packet)), ...more];
	return lines.length > 0 ? lines.join("\n") : "- It names no file of this repository.";
}

function changeOf({ change }: ReportInThePacket, repository: string): string {
	switch (change.state) {
		case "merged":
			return `Merged by ${pullRequestNamed(repository, change.pullRequest)} as ${commitNamed(repository, change.commit)}.`;
		case "not-merged":
			return `${pullRequestNamed(repository, change.pullRequest)} was closed without a merge.`;
		case "no-pull-request":
			return "No pull request.";
	}
}

const quoted = (text: string) => `> ${inertText(withoutSecrets(text)).replaceAll(/\r\n?|\n/g, "\n> ")}`;

function evidenceOf({ untrusted: { lesson, review } }: ReportInThePacket): string {
	const said = isFreeText(lesson)
		? lesson.freeText
		: Object.entries(lesson ?? {})
				.map(([field, text]) => `${field}: ${text}`)
				.join("\n");
	const cut = review?.cut ? "\n(cut here)" : "";
	return [
		...(said ? [`Lesson:\n\n${quoted(said)}`] : []),
		...(review ? [`Review that requested changes:\n\n${quoted(`${review.text}${cut}`)}`] : []),
	].join("\n\n");
}

function reportText(templates: TemplateFiles, report: ReportInThePacket, packet: LessonPacket): string {
	const { repository } = packet;
	const { run, issue, comment } = report;
	const url = `https://github.com/${repository}/issues/${issue}#issuecomment-${comment}`;
	const facts = {
		"report.run": `\`${run}\``,
		"report.source": `[the end of this run on #${issue}](${url})`,
		"report.change": changeOf(report, repository),
		[LINES.files]: filesOf(report, packet),
		[LINES.evidence]: evidenceOf(report),
	};
	return renderDocument(templates, "upkeep.report", { facts });
}

function thatFit(texts: readonly string[]): readonly string[] {
	let bytes = 0;
	const overflow = texts.findIndex((text, index) => {
		bytes += Buffer.byteLength(text);
		return index >= MOST_REPORTS_IN_ONE_ISSUE || (index > 0 && bytes > MOST_BYTES_OF_THE_REPORTS);
	});
	return overflow < 0 ? texts : texts.slice(0, overflow);
}

function guideLines(topic: string, packet: LessonPacket): string {
	const main = isAMainGuideOf(packet);
	const link = (path: string) => fileNamed(packet.repository, packet.current, path);
	const guides = packet.guides
		.filter(({ path }) => main(path))
		.map(({ path }) => `- ${link(path)}: ${isProjectSkill(path) ? "project skill" : "every run loads it"}`);
	return topic === TOPIC_OF_THE_MAIN_GUIDES
		? guides.join("\n")
		: [`- ${link(topic)}: the topic of this issue`, ...guides].join("\n");
}

const titleOf = (topic: string) =>
	topic === TOPIC_OF_THE_MAIN_GUIDES
		? "The main guides say what recent runs learned"
		: shortTitle(`What recent runs learned is in ${topic}`, LONGEST_TITLE);

function draftOf(templates: TemplateFiles, { topic, reports }: Topic, packet: LessonPacket, waiting: number) {
	const { repository, current } = packet;
	const shown = thatFit(reports.map((report) => reportText(templates, report, packet)));
	const left = reports.length - shown.length + waiting;
	const facts = {
		"upkeep.about": topic === TOPIC_OF_THE_MAIN_GUIDES ? "the main guides" : fileNamed(repository, current, topic),
		"upkeep.count": `Reports in this issue: ${shown.length}. Reports left for later: ${left}.`,
		"run.commit": commitNamed(repository, current),
		[LINES.guides]: guideLines(topic, packet),
		[LINES.reports]: shown.join("\n\n"),
	};
	const runs = reports.slice(0, shown.length).map(({ run }) => run);
	const body = renderDocument(templates, "upkeep", { facts });
	return { topic, title: titleOf(topic), body, readAt: current, runs };
}

export function upkeepDraftsOf(templates: TemplateFiles, pass: LessonPass): UpkeepDraft[] {
	if (pass.kind !== "look") {
		return [];
	}
	const { packet, left } = pass;
	const open = packet.openTasks.map(({ topic }) => topic);
	return topicsIn(packet)
		.filter(({ topic }) => !open.includes(topic))
		.map((topic) => {
			const inOtherTopics = packet.reports.length - topic.reports.length;
			return draftOf(templates, topic, packet, inOtherTopics + left.forTheNextPass.length);
		});
}
