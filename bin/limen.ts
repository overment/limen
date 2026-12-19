import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { entryOfCopy, selectedCopy } from "../host/release-path.ts";

const here = join(import.meta.dirname, "..");
const selected =
	process.platform === "darwin" ? selectedCopy({ home: homedir(), environment: process.env }, here) : here;
const entry = selected === here ? join(here, "bin", "main.ts") : entryOfCopy(selected);
await import(pathToFileURL(entry).href);
