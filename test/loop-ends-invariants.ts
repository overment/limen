import { isWritten, OUTCOMES_OF_THE_LOOP } from "./loop-ends-world.ts";
import type { Broken } from "./loop-invariants.ts";
import type { World, WorldIssue } from "./loop-world.ts";

const KEYS_THAT_ARE_WRITTEN_AGAIN = ["push:"];

function endsNotOver(world: World, issue: WorldIssue): string[] {
	const missing: string[] = [];
	for (const mark of issue.runs) {
		const end = world.endsOfRuns.get(mark.run);
		const published = !OUTCOMES_OF_THE_LOOP.includes(mark.outcome);
		if (published && end?.mark.outcome !== mark.outcome) {
			missing.push(`${mark.run}: its mark reads ${mark.outcome}, its handoff ${end?.mark.outcome ?? "nothing"}`);
		}
		if (published && end?.verdict !== undefined && !isWritten(world, `review:${mark.run}`)) {
			missing.push(`${mark.run}: no review`);
		}
	}
	const outlived = issue.lock && issue.runs.some((mark) => mark.run === issue.lock?.data.run);
	return outlived
		? [...missing, `#${issue.number}: the lock of ${issue.lock?.data.run} outlived its ended mark`]
		: missing;
}

export function endsThatAreNotOver(world: World): Broken[] {
	return world.issues.flatMap((issue) =>
		endsNotOver(world, issue).map((detail): Broken => ["end-that-is-not-over", detail]),
	);
}

export function writtenTwice(world: World): Broken[] {
	return [...world.written]
		.filter(([key, count]) => count > 1 && !KEYS_THAT_ARE_WRITTEN_AGAIN.some((again) => key.startsWith(again)))
		.map(([key, count]): Broken => ["written-twice", `${key} was written ${count} times`]);
}
