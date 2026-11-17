// U1: ticket front matter faults each give the ticket file, the line and a fix; `limen ticket check` and land read these.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openQuestions } from "../src/commands/ask.ts";
import { checkTickets, readTickets } from "../src/picture/tickets.ts";
import { privatePlanningTask, ticketPointers } from "../src/project/planning.ts";

const tickets: Record<string, string> = {
	"active/F780-place":
		"---\ntouches:\n  - plant.viewer\n  - plant.misspelled\nopened: 2026-10-06\n---\n# F780 · Place\n\n## Outcome\n\nAdam reads **one** page. It stays current.\n",
	"active/F781-fields":
		'---\ntouch: plant.viewer\ntouches: plant.viewer\nopened: 2026-02-30\nneeds-adam: "First line\\nsecond line"\nwrong: This is wrong.\nwrong-on: 2026-10-06\n---\n# F781 · Fields\n',
	"active/F782-flags":
		"---\nopened: 2026-10-06\nneeds-adam: Decide today.\nwrong-on: 2026-10-05\n---\n# F782 · Flags\n",
	"active/F783-legacy": "# F783 Legacy ticket\n",
	"active/F785-duplicate":
		"---\ntouches:\n  - plant.viewer\n  - plant.viewer\nopened: 2026-10-06\nneeds-adam: Keep the atlas?\n" +
		"needs-adam-on: 2026-10-05\nwrong: The context is lost.\nwrong-on: 2026-10-04\n---\n# F785 · Duplicate place\n",
	"active/F786-unclosed": "---\ntouches:\n  - plant.viewer\n",
	"active/F778-finish-signal": "---\ntouches:\n  - plant.viewer\nopened: 2026-10-06\n---\n# F778 · Finish signal\n",
	"active/F778-job-done": "# F778 · Job done\n",
	"done/2026-10/F778-older": "# F778 · Older\n",
};

test("each ticket fault is reported at its own file and line with a fix, and the valid fields still load", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "u1-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const [folder, text] of Object.entries(tickets)) {
		await mkdir(join(root, "spec/features", folder), { recursive: true });
		await writeFile(join(root, "spec/features", folder, "ticket.md"), text);
	}
	const read = await readTickets(root);
	const diagnostics = [...read.diagnostics, ...checkTickets(read.tickets, new Set(["plant.viewer"]))];
	const found = diagnostics.map((d) => `${d.level} ${d.code} ${d.source}:${d.line}`).sort();
	const at = (level: string, code: string, folder: string, line: number) =>
		`${level} ${code} spec/features/${folder}/ticket.md:${line}`;
	const expected = [
		at("error", "ticket.unknown-touch", "active/F780-place", 4),
		at("error", "ticket.bad-field", "active/F781-fields", 2),
		at("error", "ticket.bad-field", "active/F781-fields", 3),
		at("error", "ticket.bad-field", "active/F781-fields", 4),
		at("warn", "ticket.no-touches", "active/F781-fields", 3),
		at("error", "ticket.bad-field", "active/F781-fields", 5),
		at("error", "ticket.bad-field", "active/F782-flags", 3),
		at("error", "ticket.bad-field", "active/F782-flags", 4),
		at("warn", "ticket.no-touches", "active/F782-flags", 1),
		at("error", "ticket.no-front-matter", "active/F783-legacy", 1),
		at("error", "ticket.bad-field", "active/F785-duplicate", 4),
		at("error", "ticket.bad-field", "active/F786-unclosed", 1),
		at("error", "ticket.no-front-matter", "active/F778-job-done", 1),
		at("warn", "ticket.duplicate-id", "active/F778-job-done", 1),
		at("warn", "ticket.duplicate-id", "done/2026-10/F778-older", 1),
	].sort();
	assert.deepEqual(found, expected);
	for (const item of diagnostics) {
		assert.match(item.message, /; fix: \S/);
	}

	const byId = new Map(read.tickets.map((ticket) => [ticket.id, ticket]));
	assert.equal(byId.get("f778")?.path, "spec/features/active/F778-finish-signal/ticket.md");
	assert.equal(byId.get("f780")?.purpose, "Adam reads one page.");
	assert.deepEqual(byId.get("f780")?.touches, ["plant.viewer", "plant.misspelled"]);
	assert.deepEqual(byId.get("f781")?.wrong, { problem: "This is wrong.", on: "2026-10-06" });
	assert.equal(byId.get("f783")?.title, "Legacy ticket");
	assert.deepEqual(
		(await openQuestions([root])).map((ask) => `${ask.id} ${ask.at} ${ask.text}`),
		["F785 2026-10-05 Keep the atlas?"],
	);
});

test("a Ticket: pointer is a token that ends in .md without its quote marks; another word after Ticket: is prose", async () => {
	const task = 'Ticket: `spec/a/ticket.md`, Ticket: "spec/b.md". Ticket: the F1556 work. Ticket: spec/c/ticket.md';
	const paths = ticketPointers(task).map(({ path }) => path);
	assert.deepEqual(paths, ["spec/a/ticket.md", "spec/b.md", "spec/c/ticket.md"]);
	// An absolute pointer is looked for only in the root that holds it, and a root that is gone holds nothing.
	const message = "Ticket: /gone/plant/a.md is not in /gone/plant; commit it on the spawning branch or land it first";
	const checkout = { root: "/gone/tree", lasting: String };
	await assert.rejects(privatePlanningTask("/gone/plant", "Ticket: /gone/plant/a.md", checkout), { message });
});
