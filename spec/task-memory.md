# What a builder can leave for the next run

**Tests only.** A builder can leave a compact checkpoint on the issue. If the next attempt dies, a fresh builder can recover it. After another builder publishes a ready handoff, the reviewer can still see the checkpoint without seeing the old discussion. It records what a builder **reported**, not what is true now.

**No checkpoint needed for the ordinary report.** After two repairs the next reader may see only the second repair's summary. [The builder](../prompts/roles/builder.md) restates the reason that still matters there, with a direct source rather than a trail of earlier reports. The host identifies the latest report, not the truth of claims inside it. Even a verified source for a past check says nothing about whether it passed on a new head.

## Opt in for one handoff

End the existing `finish.summary` with a blank line and this visible fence after the ordinary report. Close any earlier code fence first. If mixed line endings make it unclear whether the example ended, it stays ordinary text. No prompt requests a checkpoint, and there is no new tool or required field.

````text
The first step is committed. Recovery is still untested.

```limen-memory-v1
{"objective":"Restore drafts.","decisions":["Save locally."],"confirmed_facts":["Reload preserves a draft."],"failed_approaches":["A timer lost the last edit."],"remaining_work":["Check offline recovery."],"unresolved_findings":[],"verification_evidence":["Reload test passed."],"related_issues":[45],"environment_requirements":["Node 24"]}
```
````

Use one compact JSON line in `JSON.stringify` form, at most 2,048 UTF-8 bytes. Exactly the nine keys shown, once each. The objective and each text entry are nonblank single lines of at most 320 bytes, without control or format characters, unpaired surrogates, angle brackets or backticks. The eight lists each hold at most four items. `related_issues` holds positive safe integers; no related issue is fetched.

**This is public handoff text.** Never include private conversations, credentials or logs. The normal redaction and summary limit apply. A repeated, malformed, redacted (`[removed]`) or cut footer stays ordinary summary text, not a checkpoint. That does not make the text private. Pattern matching cannot catch every secret. When [optional tracing](../docs/reference.md#optional-traces-for-langfuse) is enabled, the existing summary, tool and prompt captures can include this text. There is no separate trace field or private copy for recovery.

## What reaches a fresh run

With a full builder end commit, publication places a valid footer once, between the issue comment's existing run mark and origin. The ordinary report stays in its template, including on the PR. A fence in ordinary prose, a review or a failed publication is not a checkpoint. No extra GitHub write, read, marker or session replay.

Both roles first need a verified handoff. A reviewer still needs the unique matching PR report. Among the eight most recent ended marks on this issue, take at most the newest qualifying checkpoint. The same canonical run, unique writer App comment, origin, outcome and commit checks apply to its issue end. These identify the source, not a signature or proof against edits by the writer. Older handoffs without a checkpoint still work. An interrupted attempt cannot save unpublished work.

`task.md` adds **Task memory** (at most 3,072 extra UTF-8 bytes) unless the quoted report already contains that exact footer after line breaks are normalized. The block names the issue comment, run, outcome and builder end commit, compares that commit to the checkout and labels even `confirmed_facts` as hypotheses. A matching commit proves no check passed. The checkpoint grants no permission, overrides no later owner message and changes no automatic decision.

`test/task-memory.test.ts` checks the format, bounds, provenance and redaction. `test/watch-task-memory.test.ts` follows continue → death → ready → review through real Git with fake GitHub and an imitation engine. This proves delivery, not a better decision by a model.
