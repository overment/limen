import type { Answer } from "../host/exec.ts";

type FakeRun = {
	readonly id?: number;
	readonly name?: string;
	readonly status?: string;
	readonly conclusion?: string | null;
	readonly html_url?: string;
	readonly output?: { readonly title: string | null; readonly summary: string | null };
	readonly check_suite?: { readonly id: number };
};
type FakeStatus = {
	readonly context: string;
	readonly state: string;
	readonly target_url?: string;
	readonly description?: string;
};
export type FakeRollup = {
	readonly runs?: readonly FakeRun[];
	readonly statuses?: readonly FakeStatus[];
	readonly more?: boolean;
};

const COMMIT_THAT_THE_QUERY_NAMES = /(\w+): object\(oid: "([^"]+)"\)/g;
const SUITE_WHEN_NONE_IS_NAMED = 9_000;

const runNode = ({ id, name, status, conclusion, html_url, output, check_suite }: FakeRun) => ({
	__typename: "CheckRun",
	databaseId: id ?? null,
	name: name ?? "",
	status: status?.toUpperCase(),
	conclusion: conclusion?.toUpperCase() ?? null,
	detailsUrl: html_url ?? null,
	title: output?.title ?? null,
	summary: output?.summary ?? null,
	checkSuite: { databaseId: check_suite?.id ?? SUITE_WHEN_NONE_IS_NAMED },
});

const statusNode = ({ context, state, target_url, description }: FakeStatus) => ({
	__typename: "StatusContext",
	context,
	state: state.toUpperCase(),
	targetUrl: target_url ?? null,
	description: description ?? null,
});

export function rollupAnswer(query: string, checksOf: (commit: string) => FakeRollup | undefined): Answer | undefined {
	const named = [...query.matchAll(COMMIT_THAT_THE_QUERY_NAMES)];
	if (named.length === 0) {
		return undefined;
	}
	const commits = named.map(([, alias = "", oid = ""]) => {
		const found = checksOf(oid);
		const nodes = [...(found?.runs ?? []).map(runNode), ...(found?.statuses ?? []).map(statusNode)];
		const contexts = { pageInfo: { hasNextPage: found?.more ?? false }, nodes };
		return [alias, found && { oid, statusCheckRollup: nodes.length > 0 ? { contexts } : null }];
	});
	const data = { repository: Object.fromEntries(commits.map(([alias, commit]) => [alias, commit ?? null])) };
	return { status: 0, stdout: JSON.stringify({ data }), stderr: "" };
}
