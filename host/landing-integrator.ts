import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { repeatedKeys } from "../extension/references.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { oneObjectOrItsFault } from "../github/api-json.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import { runArtifactStep } from "./artifact-step.ts";
import { type EngineChoice, oneAnswer, onlyTheAssembledContext, secretsOfTheMachine } from "./engine.ts";
import { withoutTokenVariables } from "./github-token.ts";
import { landingChannel } from "./landing-channel.ts";
import type { LandingTools } from "./landing-tools.ts";
import { withoutLangfuseVariables } from "./limen-home.ts";
import { requireLandingProvider } from "./own-tools.ts";
import { settingsOfTheProvider } from "./provider-settings.ts";

export type Combination = {
	readonly pullRequest: number;
	readonly path: string;
	readonly text: string;
	readonly tree: string;
};
export type Drop = { readonly pullRequest: number; readonly diagnosis: string };
export type Evidence = {
	readonly checkout: string;
	readonly base: string;
	readonly candidates: readonly { readonly pullRequest: number; readonly head: string; readonly diff: string }[];
	readonly conflicts: readonly number[];
	readonly failure: string;
	readonly output: string;
	readonly combination: Combination | undefined;
};
export type Integrate = (scratch: string, evidence: Evidence, stop: AbortSignal) => Promise<string>;
const MOST_MS = 300_000;
const ADAPTER = fileURLToPath(new URL("../extension/landing-tools.ts", import.meta.url));
const PROMPT = fileURLToPath(new URL("../prompts/integrate.md", import.meta.url));
const MOST_BYTES = 192 * 1024;

export async function askIntegrator(
	engine: EngineChoice,
	scratch: string,
	evidence: Evidence,
	stop: AbortSignal,
	reserve: () => void,
	investigation: LandingTools,
) {
	requireLandingProvider(engine);
	const prompt = await readFile(PROMPT, "utf8");
	const secrets = secretsOfTheMachine(engine.environment);
	const redact = (_key: string, value: unknown) => (typeof value === "string" ? withoutSecrets(value, secrets) : value);
	const input = JSON.stringify(evidence, redact);
	if (Buffer.byteLength(input) + Buffer.byteLength(prompt) > MOST_BYTES) {
		throw Error("Landing evidence exceeds the integration budget");
	}
	const task = join(scratch, "integration.md");
	await writeFile(task, input, { flag: "wx", mode: 0o600 });
	await writeFile(join(scratch, FIXED_PROMPT_FILE), prompt, { flag: "wx", mode: 0o600 });
	const args = [...oneAnswer(engine, ADAPTER), ...onlyTheAssembledContext(scratch), `@${task}`];
	const env = {
		...withoutLangfuseVariables(withoutTokenVariables(withoutLocalGitVariables(engine.environment))),
		...settingsOfTheProvider(engine, join(scratch, "agent")),
	};
	stop.throwIfAborted();
	reserve();
	const session = landingChannel(investigation, stop);
	try {
		const answer = await runArtifactStep(engine.binary, args, {
			cwd: scratch,
			env,
			stop: session.signal,
			timeoutMs: MOST_MS,
			outputBytes: 4096,
			channel: session.channel,
		});
		await session.confirm();
		return answer;
	} finally {
		session.close();
	}
}

export function decision(answer: string, evidence: Evidence): Drop | Combination {
	const fields = oneObjectOrItsFault(answer);
	if (typeof fields !== "string" && !repeatedKeys(answer, fields)) {
		const size = Object.keys(fields).length;
		const { combination, candidates } = evidence;
		if (size === 1 && combination && fields.combine === combination.pullRequest) {
			return combination;
		}
		const { drop, diagnosis } = fields;
		if (
			size === 2 &&
			typeof drop === "number" &&
			candidates.some(({ pullRequest }) => pullRequest === drop) &&
			typeof diagnosis === "string" &&
			diagnosis.trim() &&
			diagnosis.length <= 500
		) {
			return { pullRequest: drop, diagnosis };
		}
	}
	throw Error("No applicable landing decision");
}
