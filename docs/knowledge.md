# Give a project more than one knowledge source

A game and a renderer can share a design library without sharing their product notes. A project may use one library, several, or none. Each library is an approved set of Markdown pages from one Git commit. They can come from different repositories or from different parts of the same repository.

Limen still checks out only the code. `AGENTS.md` and `context` in the code repository set the standard. A library supplies **evidence, not instructions**. An issue, a link in a note or a proposed branch cannot grant access.

## Decide what to include

[The first turn](how-it-works.md#what-reaches-the-first-turn) should explain the task without requiring a search. Keep a binding constraint in the code repository. Export a page when it helps explain a choice. Leave unrelated material out of the export entirely: on-demand pages are still readable.

For example, the game’s `street` library could include a short introduction and a traffic study. Both the game and renderer could use a second `design` library. Give each audience its own export if it should see only part of a library. A project cannot conceal an exported page by omitting `always`.

## Prepare a library

Use the root of a trusted local Git checkout and a reviewed, full 40-digit Git commit ID. No network service, model or index server is required. The source does not need to exist on a run machine. Keep any private source checkout outside the machine's command folders. Do not mount the source as a shared folder.

In a private working area, write a manifest for a single source. The paths are exact, from the Git root. Use `.md` paths of at most 192 UTF-8 bytes. Each component starts with a letter, number or underscore. Spaces, dots, parentheses and hyphens are also allowed after the first character. No hidden or parent components. `always` puts that page in the initial conversation. Omit it for on-demand use.

```json
{
  "id": "street",
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "documents": [
    { "path": "Product/vision.md", "always": true },
    { "path": "Design/Traffic.md" }
  ]
}
```

From the reviewed Limen checkout, run this local helper with an **existing private output directory**:

```sh
node bin/knowledge-export.ts /path/to/game-notes street.json /private/exports
node bin/knowledge-export.ts /path/to/design-library design.json /private/exports
```

The second manifest uses its own `id` (`design`), commit and pages. The helper reads committed blobs, not working files. It writes one `<sha256>.json` per source and prints its `{id,sha256}` pin. Review the export, including filenames and links. **Every selected page is available to the model, both roles and potentially logs and outputs.** This is not a publication system. Neither a public flag nor a private flag selects a page. Export only nonsensitive material approved for this audience. A digest identifies bytes, not who approved them.

## Authorize and request separately

Copy only the reviewed exports to `references/` next to `apps.json` on each eligible sandboxed machine. Distribution is not authorization. Keep unrelated vaults, credentials and unpublished notes off those machines. The operator adds `knowledge` to machine configuration, keyed by the full name of each code repository. Replace the illustrative hashes with the helper's output:

```json
{
  "repositories": ["north/game", "north/renderer", "guest/game"],
  "knowledge": {
    "north/game": [
      {"id":"street","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
      {"id":"design","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
    ],
    "north/renderer": [
      {"id":"design","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
    ]
  }
}
```

The owner of `north/game` requests those exact pins on its default branch. Add this field to `.github/limen.json`, retaining existing review, merge and context settings:

```json
{
  "knowledge": [
    {"id":"street","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
    {"id":"design","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
  ]
}
```

`north/renderer` can request `design` alone. `guest/game` gets neither. No request means no knowledge tools, even with a grant. A request missing any matching grant or valid file fails as a whole; there is no fallback to another source or revision. Run `limen doctor --repo north/game` on each machine before enabling work. Upgrade all readers before adding either field. An old reader rejects unknown fields.

## Inside a run

The builder and reviewer use the same pins for the same base commit. For the `street` example, the initial message names the source and Git revision, reports two pages and includes the text of `street/Product/vision.md`. It does not include the traffic study. To investigate a crossing, the agent can find and open that study:

- `knowledge_list({})` lists qualified names. Pass `source` to list one library.
- `knowledge_search({query: "crosswalk"})` finds literal text across approved paths and bodies, ignoring case. Pass `source` to narrow the search. Results name matching pages, not an interpretation of their relevance.
- `knowledge_read({path: "street/Design/Traffic.md"})` reads one exact name. `design/Design/Traffic.md` is a different page. Links do not fetch more content.

List and search return at most 24 paths. When a result has `nextOffset`, pass that value as `offset` with the same filters. The initial message persists in the Pi session. Limen omits the tagged message and direct knowledge tool payloads from its optional traces, not text an agent repeats in its answer.

Keep the export small: up to eight sources, 32 KiB per JSON export, 64 KiB of exports per run, 64 documents per source and 8 KiB of initial page text across sources. The separate plain Markdown `references` feature is unchanged.

## Update or withdraw a source

To update, export and approve a new revision, distribute it, then coordinate the machine and repository pin change. Pause new starts while pins disagree. A builder and reviewer with different base commits can have different pins. Compare their recorded pins before accepting the review. To withdraw access, remove the machine grant. A new start cannot use it, even if a copy is still present. A running session retains its verified bytes; stop it separately if needed. Remove obsolete requests and files after checking other consumers.
