import { execOf } from "../host/exec.ts";
import { cloneOf } from "../host/workspace.ts";

const [cloneUrl = "", folder = "", to = ""] = process.argv.slice(2);

cloneOf({ git: execOf("git"), cloneUrl, localCopy: { folder, say: (line) => console.log(line) } }, [], to);
