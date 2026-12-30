import { type Exec, succeeded } from "../host/exec.ts";
import { type Fields, fieldsOf, listOf, parseJson, textIn, textOrEmpty } from "./api-json.ts";
import { type CheckOnACommit, checkRunOf, statusOf } from "./checks.ts";

export type ChecksOfACommit = {
	readonly commit: string;
	readonly checks: readonly CheckOnACommit[];
	readonly allRead: boolean;
};

export const MOST_CHECKS_READ_OF_ONE_COMMIT = 100;
const WHAT = "the read of the checks of the base branch";
const STATE_OF_A_STATUS_THAT_IS_AWAITED = "expected";

const aliasOf = (index: number) => `commit${index}`;

const queryOf = (commits: readonly string[]) => `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${commits.map((commit, index) => `${aliasOf(index)}: object(oid: "${commit}") { ...checked }`).join("\n    ")}
  }
}
fragment checked on Commit {
  oid
  statusCheckRollup {
    contexts(first: ${MOST_CHECKS_READ_OF_ONE_COMMIT}) {
      pageInfo { hasNextPage }
      nodes {
        __typename
        ... on CheckRun { databaseId name status conclusion detailsUrl title summary checkSuite { databaseId } }
        ... on StatusContext { context state targetUrl description }
      }
    }
  }
}`;

const inTheWordsOfRest = (fields: Fields, name: string) => textOrEmpty(fields, name).toLowerCase();

function checkOf(value: unknown): CheckOnACommit {
	const node = fieldsOf(value, WHAT);
	const kind = textIn(node, "__typename", WHAT);
	if (kind === "CheckRun") {
		return checkRunOf({
			id: node.databaseId,
			name: node.name,
			status: inTheWordsOfRest(node, "status"),
			conclusion: inTheWordsOfRest(node, "conclusion"),
			html_url: node.detailsUrl,
			output: { title: node.title, summary: node.summary },
			check_suite: { id: fieldsOf(node.checkSuite, WHAT).databaseId },
		});
	}
	if (kind !== "StatusContext") {
		throw new Error(`${WHAT} gave a check of the unknown kind ${kind}.`);
	}
	const state = inTheWordsOfRest(node, "state");
	return statusOf({
		context: node.context,
		state: state === STATE_OF_A_STATUS_THAT_IS_AWAITED ? "pending" : state,
		target_url: node.targetUrl,
		description: node.description,
	});
}

function checksIn(value: unknown, commit: string): ChecksOfACommit {
	const object = fieldsOf(value, `the commit ${commit}`);
	if (object.oid !== commit) {
		throw new Error(`${WHAT} gave another commit than ${commit}.`);
	}
	if (object.statusCheckRollup === null) {
		return { commit, checks: [], allRead: true };
	}
	const contexts = fieldsOf(fieldsOf(object.statusCheckRollup, WHAT).contexts, WHAT);
	const allRead = fieldsOf(contexts.pageInfo, WHAT).hasNextPage === false;
	return { commit, checks: listOf(contexts.nodes, WHAT).map(checkOf), allRead };
}

export function checksOfCommits(gh: Exec, repository: string, commits: readonly string[]): ChecksOfACommit[] {
	if (commits.length === 0) {
		return [];
	}
	const [owner, name] = repository.split("/");
	const argv = ["api", "graphql", "-f", `query=${queryOf(commits)}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
	const response = fieldsOf(parseJson(succeeded(gh({ argv }), WHAT), WHAT), WHAT);
	const found = fieldsOf(fieldsOf(response.data, WHAT).repository, WHAT);
	return commits.map((commit, index) => checksIn(found[aliasOf(index)], commit));
}
