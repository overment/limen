import { readFileSync } from "node:fs";
import { type Fields, fieldsOf, listOf, numberIn, parseJson, textIn } from "../github/api-json.ts";
import { sameName } from "../github/names.ts";
import { render } from "../github/templates.ts";
import { REPOSITORY_NAME } from "../host/config.ts";
import { type Exec, succeeded } from "../host/exec.ts";

const QUERY = `query($owner:String!, $repo:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner, name:$repo) {
    id nameWithOwner visibility
    issue(number:$number) {
      id number state updatedAt
      subIssues(first:25, after:$cursor) {
        totalCount pageInfo { endCursor hasNextPage }
        nodes {
          id number state stateReason updatedAt repository { id } parent { id }
          subIssuesSummary { total }
          closedByPullRequestsReferences(first:5, includeClosedPrs:true) {
            pageInfo { hasNextPage }
            nodes { number merged repository { id } mergeCommit { oid } }
          }
        }
      }
    }
  }
}`;
const WHAT = "outcome evidence";
const object = (value: unknown) => fieldsOf(value, WHAT);
const text = (value: Fields, key: string) => textIn(value, key, WHAT);
const list = (value: Fields) => listOf(value.nodes, WHAT).map(object);

function requireFact(ok: unknown): asserts ok {
	if (!ok) {
		throw Error("Incomplete or inconsistent outcome evidence.");
	}
}

function count(value: Fields, key: string, minimum = 0) {
	const n = numberIn(value, key, WHAT);
	requireFact(Number.isSafeInteger(n) && n >= minimum);
	return n;
}

function stateOf(value: Fields) {
	const state = value.state;
	requireFact(state === "OPEN" || state === "CLOSED");
	return state;
}

function closingRevisions(node: Fields, repositoryId: string, receipts: Map<number, string | null>) {
	const connection = object(node.closedByPullRequestsReferences);
	requireFact(object(connection.pageInfo).hasNextPage === false);
	const prs = list(connection);
	requireFact(prs.length <= 5);
	return prs.flatMap((pr) => {
		requireFact(typeof pr.merged === "boolean" && object(pr.repository).id === repositoryId);
		const number = count(pr, "number", 1);
		const commit = pr.merged ? text(object(pr.mergeCommit), "oid") : null;
		requireFact(commit === null || /^(?!0{40}$)[a-f0-9]{40}$/.test(commit));
		requireFact(!receipts.has(number) || receipts.get(number) === commit);
		receipts.set(number, commit);
		return commit === null ? [] : [{ pr: number, commit }];
	});
}

type Parent = { readonly number: number; readonly id?: string; readonly children?: number; readonly updated?: string };

function childOf(
	node: Fields,
	parent: number,
	parentId: string,
	repositoryId: string,
	receipts: Map<number, string | null>,
) {
	requireFact(object(node.repository).id === repositoryId && object(node.parent).id === parentId);
	const state = stateOf(node);
	const reason = node.stateReason;
	requireFact(
		reason === null ||
			(typeof reason === "string" && ["COMPLETED", "NOT_PLANNED", "REOPENED", "DUPLICATE"].includes(reason)),
	);
	return {
		parent,
		number: count(node, "number", 1),
		state,
		reason,
		updated: text(node, "updatedAt"),
		children: count(object(node.subIssuesSummary), "total"),
		merges: closingRevisions(node, repositoryId, receipts),
	};
}

function getPage(gh: Exec, repository: string, number: number, cursor: string | undefined) {
	const [owner, repo] = repository.split("/");
	const argv = [
		"api",
		"graphql",
		"-f",
		`query=${QUERY}`,
		"-f",
		`owner=${owner}`,
		"-f",
		`repo=${repo}`,
		"-F",
		`number=${number}`,
	];
	if (cursor) {
		argv.push("-f", `cursor=${cursor}`);
	}
	const result = object(parseJson(succeeded(gh({ argv, timeoutMs: 10000 }), WHAT), WHAT));
	requireFact(result.errors === undefined || (Array.isArray(result.errors) && result.errors.length === 0));
	const source = object(object(result.data).repository);
	requireFact(source.visibility === "PRIVATE" && sameName(text(source, "nameWithOwner"), repository));
	const issue = object(source.issue);
	requireFact(issue.number === number);
	const connection = object(issue.subIssues);
	const page = object(connection.pageInfo);
	requireFact(typeof page.hasNextPage === "boolean");
	const next = page.hasNextPage ? text(page, "endCursor") : undefined;
	requireFact(!page.hasNextPage || (next && next.length <= 1024));
	return { repositoryId: text(source, "id"), issue, connection, next };
}

function childrenOnPage(connection: Fields, next: string | undefined, cursors: Set<string>) {
	const nodes = list(connection);
	requireFact(nodes.length <= 25);
	if (next) {
		requireFact(nodes.length && !cursors.has(next));
		cursors.add(next);
	}
	return nodes;
}

export function recoverOutcome(gh: Exec, repository: string, number: number) {
	requireFact(REPOSITORY_NAME.test(repository) && Number.isSafeInteger(number) && number > 0);
	const observedAt = new Date().toISOString();
	const parents: Parent[] = [{ number }];
	const seen = new Set([number]);
	const identities = new Set<string>();
	const rows: ReturnType<typeof childOf>[] = [];
	const receipts = new Map<number, string | null>();
	let repoId: string | undefined;
	let pages = 0;
	const states = new Map<number, string>();
	for (const parent of parents) {
		let cursor: string | undefined;
		let expected = parent.children;
		let version = parent.updated;
		let id = parent.id;
		let received = 0;
		const cursors = new Set<string>();
		do {
			requireFact(++pages <= 32);
			const { repositoryId, issue, connection, next } = getPage(gh, repository, parent.number, cursor);
			const state = stateOf(issue);
			requireFact((states.get(parent.number) ?? state) === state);
			states.set(parent.number, state);
			repoId ??= repositoryId;
			id ??= text(issue, "id");
			version ??= text(issue, "updatedAt");
			expected ??= count(connection, "totalCount");
			requireFact(repoId && id && version && repoId === repositoryId && issue.id === id && issue.updatedAt === version);
			requireFact(expected === connection.totalCount && expected <= 500 && Number.isFinite(Date.parse(version)));
			identities.add(id);
			const nodes = childrenOnPage(connection, next, cursors);
			for (const node of nodes) {
				const row = childOf(node, parent.number, id, repositoryId, receipts);
				const childId = text(node, "id");
				requireFact(childId && !seen.has(row.number) && !identities.has(childId) && rows.length < 500);
				requireFact(Number.isFinite(Date.parse(row.updated)));
				seen.add(row.number);
				states.set(row.number, row.state);
				identities.add(childId);
				rows.push(row);
				if (row.children > 0) {
					parents.push({ ...row, id: childId });
				}
			}
			received += nodes.length;
			cursor = next;
		} while (cursor);
		requireFact(received === expected);
	}
	const open = rows.filter((row) => row.state === "OPEN").map((row) => row.number);
	const completed = rows.filter((row) => row.state === "CLOSED" && row.reason === "COMPLETED").length;
	return {
		repository,
		number,
		rootState: states.get(number),
		observedAt,
		pages,
		rows,
		open,
		completed,
		acceptance: "unverified",
		owner: "coordinator unless separately acknowledged",
		next: open.length
			? "Check open work, stops and accepted handoffs before acting."
			: "Verify the original acceptance example, not the closure count.",
	};
}

export function childDraft(report: ReturnType<typeof recoverOutcome>, child: number, input: unknown) {
	const brief = object(input);
	requireFact(brief.repository === report.repository && brief.parent === report.number && brief.child === child);
	requireFact(report.rootState === "OPEN" && report.open.includes(child));
	const promise = text(brief, "promise").trim();
	const example = text(brief, "example").trim();
	const task = text(brief, "task").trim();
	for (const line of [promise, example]) {
		requireFact(line && Buffer.byteLength(line) <= 512 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line));
	}
	requireFact(task && Buffer.byteLength(task) <= 12000);
	const template = readFileSync(new URL("../templates/repository/outcome.md", import.meta.url), "utf8");
	return render(template, { summary: task, facts: { parent: String(report.number), promise, example } });
}
