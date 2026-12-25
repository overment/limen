import { FULL_COMMIT } from "../host/build.ts";
import type { Exec } from "../host/exec.ts";
import { type Fields, fieldsOf, graphqlResponse, listOf, numberIn, readObject, textIn } from "./api-json.ts";
import { argvOfAQueryAboutAnIssue, STATE_OF_AN_ISSUE, stateOfAnIssue } from "./blocked-by.ts";
import { branchName, sameName } from "./names.ts";

type ClosingCommit = { readonly commit: string; readonly pullRequest?: number };
export type ChangeOfAnIssue = {
	readonly state: "open" | "unreadable" | "not-planned" | "no-change" | "landed" | "not-landed" | "never-landed";
	readonly says: string;
	readonly closedAt?: string;
};
export const SAYS_THAT_IT_IS_OPEN = "is open";
export const SAYS_THAT_IT_WAS_NOT_PLANNED = "was closed as not planned";

const WHAT = "the change of a blocking issue";
const PULL_REQUEST = "number state isCrossRepository repository { nameWithOwner } mergeCommit { oid }";
const queryOfTheChange = (branch: string) => `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    issue(number: $number) {
      ${STATE_OF_AN_ISSUE}
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {
        nodes { ... on ClosedEvent { closer { __typename ... on Commit { oid repository { nameWithOwner } } ... on PullRequest { ${PULL_REQUEST} } } } }
      }
      closedByPullRequestsReferences(first: 50, includeClosedPrs: true) { nodes { ${PULL_REQUEST} } }
    }
    pullRequests(headRefName: "${branch}", first: 50, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { ${PULL_REQUEST} }
    }
  }
}`;

function repositoryWithTheIssue(gh: Exec, repository: string, number: number): Fields {
	const query = queryOfTheChange(branchName(number));
	const answer = gh({ argv: argvOfAQueryAboutAnIssue(query, repository, number) });
	const { data } = graphqlResponse(answer, WHAT, "issue");
	return fieldsOf(fieldsOf(data, WHAT).repository, WHAT);
}

const isOf = (repository: string) => (fields: Fields) =>
	sameName(textIn(fieldsOf(fields.repository, WHAT), "nameWithOwner", WHAT), repository);
const nodesOf = (connection: unknown) => listOf(fieldsOf(connection, WHAT).nodes, WHAT).filter((node) => node !== null);

type Closer = "Commit" | "PullRequest";

function closersOf(issue: Fields, kind: Closer): Fields[] {
	const closers = nodesOf(issue.timelineItems).map((event) => fieldsOf(event, WHAT).closer);
	return closers
		.filter((closer) => closer !== null && closer !== undefined)
		.map((closer) => fieldsOf(closer, WHAT))
		.filter((closer) => closer.__typename === kind);
}

function pullRequestsOf(read: Fields, issue: Fields, repository: string): Fields[] {
	const linked = nodesOf(issue.closedByPullRequestsReferences);
	const all = [...linked, ...nodesOf(read.pullRequests), ...closersOf(issue, "PullRequest")];
	const ofThisRepository = all
		.map((value) => fieldsOf(value, WHAT))
		.filter((pull) => pull.isCrossRepository !== true)
		.filter(isOf(repository));
	return [...new Map(ofThisRepository.map((pull) => [numberIn(pull, "number", WHAT), pull])).values()];
}

function commitIn(fields: Fields): string {
	const commit = textIn(fields, "oid", WHAT);
	if (!FULL_COMMIT.test(commit)) {
		throw new Error(`${WHAT} names no full commit.`);
	}
	return commit;
}

function commitsOf(pulls: readonly Fields[], issue: Fields, repository: string): ClosingCommit[] {
	const merged = pulls
		.filter((pull) => pull.state === "MERGED")
		.map((pull) => ({
			commit: commitIn(fieldsOf(pull.mergeCommit, WHAT)),
			pullRequest: numberIn(pull, "number", WHAT),
		}));
	const closing = closersOf(issue, "Commit").filter(isOf(repository));
	return [...merged, ...closing.map((commit) => ({ commit: commitIn(commit) }))];
}

const STATES_OF_A_COMMIT_THAT_THE_BASE_HOLDS = ["behind", "identical"];

function isOnTheBase(gh: Exec, repository: string, base: string, commit: string): boolean {
	const path = `repos/${repository}/compare/${encodeURIComponent(base)}...${commit}?per_page=1`;
	const { status } = readObject(gh, path, `the comparison of ${commit} with ${base}`);
	return typeof status === "string" && STATES_OF_A_COMMIT_THAT_THE_BASE_HOLDS.includes(status);
}

const nameOf = ({ commit, pullRequest }: ClosingCommit) =>
	`commit ${commit}${pullRequest === undefined ? "" : ` of pull request #${pullRequest}`}`;

const numbersOf = (pulls: readonly Fields[]) => pulls.map(({ number }) => `#${number}`).join(", ");

export function changeOfAnIssue(gh: Exec, repository: string, number: number, targetBranch?: string): ChangeOfAnIssue {
	const read = repositoryWithTheIssue(gh, repository, number);
	if (read.issue === null) {
		return { state: "unreadable", says: "can't be read: GitHub finds no such issue in this repository" };
	}
	const issue = fieldsOf(read.issue, WHAT);
	const { state, closedAt } = stateOfAnIssue(issue);
	if (closedAt === undefined) {
		return { state: "open", says: SAYS_THAT_IT_IS_OPEN };
	}
	if (state === "not-planned") {
		return { state, closedAt, says: SAYS_THAT_IT_WAS_NOT_PLANNED };
	}
	const base = targetBranch ?? textIn(fieldsOf(read.defaultBranchRef, WHAT), "name", WHAT);
	const pulls = pullRequestsOf(read, issue, repository);
	const commits = commitsOf(pulls, issue, repository);
	const landed = commits.filter(({ commit }) => isOnTheBase(gh, repository, base, commit));
	if (landed.length > 0) {
		return { state: "landed", closedAt, says: `landed on ${base} with ${landed.map(nameOf).join(", ")}` };
	}
	const open = pulls.filter((pull) => pull.state === "OPEN");
	const waitsOn = [
		...(open.length > 0 ? [`pull request ${numbersOf(open)} is open`] : []),
		...commits.map((commit) => `${nameOf(commit)} is not on ${base}`),
	];
	if (waitsOn.length > 0) {
		return { state: "not-landed", closedAt, says: `is closed, but ${waitsOn.join(", ")}` };
	}
	return pulls.length > 0
		? {
				state: "never-landed",
				closedAt,
				says: `was closed as completed, but pull request ${numbersOf(pulls)} was closed without a merge`,
			}
		: { state: "no-change", closedAt, says: "was closed as completed, and GitHub links no change to it" };
}
