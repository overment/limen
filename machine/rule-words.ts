import { DEFAULT_RULE, RULE_FILE } from "../github/repository-rule.ts";
import type { RepositoryRule } from "../loop/world.ts";

const REVIEW_WORDS: Readonly<Record<RepositoryRule["review"], string>> = {
	label: "when a pull request or its issue has the label review, which a run can ask for",
	always: "always",
	never: "never",
};
const MERGE_WORDS: Readonly<Record<RepositoryRule["merge"], string>> = {
	owner: "by the owner",
	approved: "by code, after an approval",
	ready: "by code, after an approval or when no review is needed",
};
const RULE_FILE_OF_THE_OWNER = JSON.stringify({ merge: "owner" } satisfies Pick<RepositoryRule, "merge">);

export const ruleInWords = (rule: RepositoryRule) =>
	`Review: ${REVIEW_WORDS[rule.review]}. Merge: ${MERGE_WORDS[rule.merge]}. Method: ${rule.method}.`;

export const noRuleFileInWords = () =>
	`No rule file, so the default holds. ${ruleInWords(DEFAULT_RULE)} To merge yourself, put ${RULE_FILE_OF_THE_OWNER} in ${RULE_FILE} on the default branch.`;
