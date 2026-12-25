import { FULL_COMMIT } from "../host/build.ts";
import type { Exec } from "../host/exec.ts";
import { type Fields, fieldsOf, listOf, numberIn, numberOfJsonKeys, parseJson, textIn } from "./api-json.ts";

export type ReviewPreview = { readonly url: string; readonly source: string };
type Source = { readonly gh: Exec; readonly repository: string; readonly taskOwnerId?: number | undefined };
type Review = { readonly pullRequest: number; readonly commit: string };

const WHAT = "the Cloudflare preview";
const COMMENTS_PER_PAGE = 100;
const PREVIEW_TIMEOUT_MS = 3000;
const BOT_DATA = /^\[cloudflare-bot-data\]: #([^\r\n]+)\r?\n\r?\n/;
const DEPLOYMENT =
	/^https:\/\/[a-f0-9]{8}-([a-z0-9](?:[a-z0-9-]{0,52}[a-z0-9])?)\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/;
const PREVIEW_CELLS = /<td><a href="([^"\s]+)">Preview<\/a><\/td>\s*<td>([a-f0-9]{7})<\/td>/g;

function fromCloudflare(comment: Fields) {
	const user = fieldsOf(comment.user, WHAT);
	if (user.type !== "Bot" || user.login !== "cloudflare-workers-and-pages[bot]" || user.id !== 73139402) {
		return false;
	}
	const app = fieldsOf(comment.performed_via_github_app, WHAT);
	return app.id === 85455 && app.slug === "cloudflare-workers-and-pages";
}

function matchingRows(comment: Fields, commit: string) {
	if (!fromCloudflare(comment)) {
		return [];
	}
	const body = textIn(comment, "body", WHAT);
	const [, encoded] = BOT_DATA.exec(body) ?? [];
	if (!encoded) {
		return [];
	}
	const json = Buffer.from(encoded, "base64").toString("utf8");
	const data = fieldsOf(parseJson(json, WHAT), WHAT);
	if (
		data.version !== 2 ||
		Buffer.from(json).toString("base64") !== encoded ||
		numberOfJsonKeys(json) !== numberOfJsonKeys(JSON.stringify(data))
	) {
		return [];
	}
	return listOf(data.rows, WHAT)
		.map((row) => fieldsOf(row, WHAT))
		.filter((row) => row.commit_hash === commit)
		.map((row) => ({ comment, body, worker: data.worker_name, row }));
}

function previewCells(body: string, commit: string) {
	if (/<!--|```|~~~|<(?:pre|code|details|template|style|script)\b/i.test(body)) {
		return [];
	}
	const parts = body.split(/^(<\/?table>)$/m);
	const table = parts[2];
	if (!table || parts.length !== 5 || parts[1] !== "<table>" || parts[3] !== "</table>") {
		return [];
	}
	return table
		.split("<tr>")
		.slice(1)
		.flatMap((row) => (row.includes("</tr>") ? [...row.slice(0, row.indexOf("</tr>")).matchAll(PREVIEW_CELLS)] : []))
		.filter((cell) => cell[2] === commit.slice(0, 7));
}

function previewOnPage(comments: readonly unknown[], repository: string, { pullRequest, commit }: Review) {
	if (comments.length >= COMMENTS_PER_PAGE) {
		return undefined;
	}
	const matches = comments.flatMap((value) => matchingRows(fieldsOf(value, WHAT), commit));
	const [match] = matches;
	if (!match || matches.length !== 1 || match.row.status !== "Deployed") {
		return undefined;
	}
	const urls = listOf(match.row.deployment_urls, WHAT);
	const [url] = urls;
	if (
		urls.length !== 1 ||
		typeof url !== "string" ||
		typeof match.worker !== "string" ||
		DEPLOYMENT.exec(url)?.[1] !== match.worker
	) {
		return undefined;
	}
	const cells = previewCells(match.body, commit);
	if (cells.length !== 1 || cells[0]?.[1] !== url) {
		return undefined;
	}
	const id = numberIn(match.comment, "id", WHAT);
	const source = `https://github.com/${repository}/pull/${pullRequest}#issuecomment-${id}`;
	if (
		!Number.isSafeInteger(id) ||
		id <= 0 ||
		textIn(match.comment, "html_url", WHAT).toLowerCase() !== source.toLowerCase()
	) {
		return undefined;
	}
	return { url, source };
}

export function cloudflarePreview(host: Source, review: Review): ReviewPreview | undefined {
	const { pullRequest, commit } = review;
	if (host.taskOwnerId || !FULL_COMMIT.test(commit) || !Number.isSafeInteger(pullRequest) || pullRequest <= 0) {
		return undefined;
	}
	const path = `repos/${host.repository}/issues/${pullRequest}/comments?per_page=${COMMENTS_PER_PAGE}`;
	try {
		const answer = host.gh({ argv: ["api", path], timeoutMs: PREVIEW_TIMEOUT_MS });
		if (answer.status !== 0) {
			return undefined;
		}
		return previewOnPage(listOf(parseJson(answer.stdout, WHAT), WHAT), host.repository, review);
	} catch {
		return undefined;
	}
}
