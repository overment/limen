import type { AppManifest } from "./manifest.ts";

const HTML_ESCAPES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

const escapedForHtml = (text: string) => text.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? "");

function page(title: string, body: string): string {
	return [
		"<!doctype html>",
		'<html lang="en">',
		`<head><meta charset="utf-8"><title>${escapedForHtml(title)}</title></head>`,
		`<body>\n<h1>${escapedForHtml(title)}</h1>\n${body}\n</body>`,
		"</html>",
		"",
	].join("\n");
}

export function startPage(manifest: AppManifest, formTarget: string): string {
	const json = JSON.stringify(manifest);
	return page(
		`Create the GitHub App ${manifest.name}`,
		[
			"<p>The button sends this manifest to GitHub. GitHub shows the App; there you press “Create GitHub App”.</p>",
			`<pre>${escapedForHtml(JSON.stringify(manifest, null, 2))}</pre>`,
			`<form action="${escapedForHtml(formTarget)}" method="post">`,
			`<input type="hidden" name="manifest" value="${escapedForHtml(json)}">`,
			`<button type="submit">Send the manifest of ${escapedForHtml(manifest.name)} to GitHub</button>`,
			"</form>",
		].join("\n"),
	);
}

type StoredPageFacts = { readonly name: string; readonly id: number; readonly installLink: string };

export function storedPage(facts: StoredPageFacts): string {
	return page(
		`The GitHub App ${facts.name} is created`,
		[
			`<p>App id: ${facts.id}. Its private key is in the key folder of this machine.</p>`,
			`<p>Install it on the repositories of Limen: <a href="${escapedForHtml(facts.installLink)}">${escapedForHtml(facts.installLink)}</a></p>`,
		].join("\n"),
	);
}

export const messagePage = (title: string, text: string) => page(title, `<p>${escapedForHtml(text)}</p>`);
