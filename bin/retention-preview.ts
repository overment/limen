import { retentionPreview } from "../machine/retention-preview.ts";

try {
	const sizes = process.argv.length === 2;
	if (!sizes && (process.argv.length !== 3 || process.argv[2] !== "--inventory-only")) {
		throw new Error("Unexpected argument");
	}
	console.log(JSON.stringify(await retentionPreview(process.env.LIMEN_RUNS_DIR ?? "", Date.now(), sizes), null, 2));
} catch {
	console.error("Preview unavailable. Set LIMEN_RUNS_DIR to an absolute, readable runs folder without links.");
	process.exitCode = 1;
}
