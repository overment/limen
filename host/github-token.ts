import type { Actor } from "../github/gh.ts";
import type { Exec } from "./exec.ts";

export type TokenOf = (actor: Actor) => string;
type Environment = Readonly<Record<string, string | undefined>>;

export const TOKEN_VARIABLES = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;
const ACTOR_OF_A_CALL_THAT_NAMES_NONE: Actor = "builder";

const isTokenVariable = (name: string) => TOKEN_VARIABLES.some((variable) => variable === name);

export function withoutTokenVariables(environment: Environment): Record<string, string | undefined> {
	return Object.fromEntries(Object.entries(environment).filter(([name]) => !isTokenVariable(name)));
}

export const withTokens =
	(gh: Exec, tokenOf: TokenOf): Exec =>
	(call) =>
		gh({
			...call,
			environment: { ...call.environment, GH_TOKEN: tokenOf(call.actor ?? ACTOR_OF_A_CALL_THAT_NAMES_NONE) },
		});

const SCOPE_OF_THE_CREDENTIAL = "credential.https://github.com.helper";
const CREDENTIAL_OF_THE_TOKEN =
	'!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f';
const NO_HELPER_OF_THE_MACHINE = "";

export const gitCredentialOfTheToken = (): Readonly<Record<string, string>> => ({
	GIT_CONFIG_COUNT: "2",
	GIT_CONFIG_KEY_0: SCOPE_OF_THE_CREDENTIAL,
	GIT_CONFIG_VALUE_0: NO_HELPER_OF_THE_MACHINE,
	GIT_CONFIG_KEY_1: SCOPE_OF_THE_CREDENTIAL,
	GIT_CONFIG_VALUE_1: CREDENTIAL_OF_THE_TOKEN,
});

export const withTheTokenAsGitCredential =
	(git: Exec): Exec =>
	(call) =>
		git({ ...call, environment: { ...gitCredentialOfTheToken(), ...call.environment } });
