export const IN_PLACE_OF_A_SECRET = "[removed]";
const SHORTEST_KNOWN_SECRET = 8;
const NAME_AND_SIGN_OF_A_SECRET = "$1";

const TOKENS_WITH_A_KNOWN_START: readonly RegExp[] = [
	/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g,
	/\bsk-[A-Za-z0-9_-]{16,}/g,
	/\bxai-[A-Za-z0-9_-]{16,}/g,
	/\bAIza[A-Za-z0-9_-]{30,}/g,
	/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
	/\bxox[abeprs]-[A-Za-z0-9-]{10,}/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
const VALUE_AFTER_THE_WORD_OF_A_LOGIN = /\b(Bearer|Basic|token(?!\s+==))(\s+)[A-Za-z0-9._~+/=-]{16,}/gi;
const NAME_OF_A_SECRET = /(?:api[_-]?key|token|secret|password|passwd|authorization|credential)[A-Za-z0-9_-]*/;
const VALUE_AFTER_THE_NAME_OF_A_SECRET = new RegExp(
	String.raw`(${NAME_OF_A_SECRET.source}["']?\s*(?::(?!:)|=(?!=))\s*["']?)[^\s"',;&]{8,}`,
	"gi",
);
const PASSWORD_IN_A_URL = /(:\/\/[^\s/:@]+:)[^\s/@]+@/g;
const LINE_OF_A_PRIVATE_KEY =
	/^.*-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----.*$|(?![\s\S]))/gm;
const LONG_WORD_OF_LETTERS_AND_DIGITS = /\b(?=[A-Za-z0-9+_=-]*[0-9])(?=[A-Za-z0-9+_=-]*[A-Za-z])[A-Za-z0-9+_=-]{40,}/g;
const GIT_SHA_OR_SHA256 = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function withoutSecrets(text: string, secretsOfThisMachine: readonly string[] = []): string {
	const known = secretsOfThisMachine
		.filter((secret) => secret.length >= SHORTEST_KNOWN_SECRET)
		.sort((a, b) => b.length - a.length);
	const withoutTheKnown = known.reduce((rest, secret) => rest.replaceAll(secret, IN_PLACE_OF_A_SECRET), text);
	const withoutTokens = TOKENS_WITH_A_KNOWN_START.reduce(
		(rest, token) => rest.replace(token, IN_PLACE_OF_A_SECRET),
		withoutTheKnown.replace(LINE_OF_A_PRIVATE_KEY, IN_PLACE_OF_A_SECRET),
	);
	return withoutTokens
		.replace(VALUE_AFTER_THE_WORD_OF_A_LOGIN, `$1$2${IN_PLACE_OF_A_SECRET}`)
		.replace(VALUE_AFTER_THE_NAME_OF_A_SECRET, `${NAME_AND_SIGN_OF_A_SECRET}${IN_PLACE_OF_A_SECRET}`)
		.replace(PASSWORD_IN_A_URL, `$1${IN_PLACE_OF_A_SECRET}@`)
		.replace(LONG_WORD_OF_LETTERS_AND_DIGITS, (word) => (GIT_SHA_OR_SHA256.test(word) ? word : IN_PLACE_OF_A_SECRET));
}
