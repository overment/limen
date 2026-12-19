import { issueTimeline } from "../machine/issue-timeline.ts";
import { MAX_TIMELINE_BYTES } from "../machine/timeline-events.ts";

async function input() {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		size += chunk.length;
		if (size > MAX_TIMELINE_BYTES) {
			throw new Error("Timeline too large");
		}
		chunks.push(chunk);
	}
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

try {
	if (process.argv.length !== 2 || process.stdin.isTTY) {
		throw new Error("Expected redirected input");
	}
	console.log(JSON.stringify(issueTimeline(await input()), null, 2));
} catch {
	console.error("Timeline unavailable. Supply bounded, consistent metadata on stdin. See docs/reference.md.");
	process.exitCode = 1;
}
