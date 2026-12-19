import type { Answer } from "../host/exec.ts";
import type { Fields } from "./api-json.ts";

const ANSWER_OF_WHAT_DOES_NOT_EXIST = "HTTP 404";
const ENCODING_OF_THE_CONTENTS_API = "base64";

export const saysNotFound = (answer: Answer) =>
	answer.status !== 0 && `${answer.stderr}${answer.stdout}`.includes(ANSWER_OF_WHAT_DOES_NOT_EXIST);

export function bytesOfAFile(fields: Fields): Buffer | undefined {
	if (fields.encoding !== ENCODING_OF_THE_CONTENTS_API || typeof fields.content !== "string") {
		return undefined;
	}
	return Buffer.from(fields.content, ENCODING_OF_THE_CONTENTS_API);
}
