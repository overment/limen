import { fieldsOf, listOf, numberIn, parseJson } from "../github/api-json.ts";
import { execOf } from "../host/exec.ts";
import { childDraft, recoverOutcome } from "../machine/outcome.ts";

async function drafts(report: ReturnType<typeof recoverOutcome>) {
	const parts: Buffer[] = [];
	let bytes = 0;
	for await (const part of process.stdin) {
		bytes += part.length;
		if (bytes > 65536) {
			throw Error("Oversized brief");
		}
		parts.push(part);
	}
	const what = "operator brief";
	const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
	const { repository, parent, promise, example, tasks } = fieldsOf(parseJson(body, what), what);
	const seen = new Set<number>();
	const result = listOf(tasks, what).map((value) => {
		const row = fieldsOf(value, what);
		const child = numberIn(row, "child", what);
		if (seen.has(child)) {
			throw Error("Repeated assignment");
		}
		seen.add(child);
		const input = { repository, parent, promise, example, child, task: row.task };
		return { child, body: childDraft(report, child, input) };
	});
	if (!result.length) {
		throw Error("Empty request");
	}
	return result;
}

try {
	const [repository, raw, mode, ...other] = process.argv.slice(2);
	if (!repository || !raw || !/^[1-9]\d*$/.test(raw) || (mode !== undefined && mode !== "--draft") || other.length) {
		throw Error("Usage");
	}
	const report = recoverOutcome(execOf("gh"), repository, Number(raw));
	const assignments = mode === "--draft" ? await drafts(report) : undefined;
	console.log(JSON.stringify({ ...report, assignments }, null, 2));
} catch {
	console.error(
		"Outcome unavailable. Check private repository access, complete relationships and trusted draft inputs.",
	);
	process.exitCode = 1;
}
