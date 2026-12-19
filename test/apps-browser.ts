import assert from "node:assert/strict";

const HTML_ENTITIES: Readonly<Record<string, string>> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&#39;": "'",
};

const unescapedHtml = (text: string) =>
	text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITIES[entity] ?? entity);

type FormOfThePage = { readonly action: string; readonly manifest: string };

export function formOf(html: string): FormOfThePage {
	const action = /<form action="([^"]*)" method="post">/.exec(html)?.[1];
	const manifest = /<input type="hidden" name="manifest" value="([^"]*)">/.exec(html)?.[1];
	assert.ok(action !== undefined && manifest !== undefined, "the page holds the form with the manifest");
	return { action: unescapedHtml(action), manifest: unescapedHtml(manifest) };
}

type PageSeen = { readonly status: number; readonly html: string; readonly url: string };

export async function openPage(url: string): Promise<PageSeen> {
	const response = await fetch(url);
	return { status: response.status, html: await response.text(), url };
}

export async function pressTheButton(
	startLink: string,
): Promise<{ readonly form: FormOfThePage; readonly back: PageSeen }> {
	const start = await openPage(startLink);
	assert.equal(start.status, 200, start.html);
	const form = formOf(start.html);
	const sent = await fetch(form.action, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ manifest: form.manifest }).toString(),
		redirect: "manual",
	});
	const location = sent.headers.get("location");
	assert.ok(location, "GitHub sends the browser back to the redirect URL");
	return { form, back: await openPage(location) };
}

export async function until(condition: () => boolean, what: string, waitMs = 5000): Promise<void> {
	const end = Date.now() + waitMs;
	while (!condition()) {
		assert.ok(Date.now() < end, `waited for: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

export async function isClosed(url: string): Promise<boolean> {
	try {
		await fetch(url);
		return false;
	} catch {
		return true;
	}
}
