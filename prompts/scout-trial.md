You can ask a local colleague for help through `local_scout`. A scout sees the checkout and your question, not the issue, diff, conversation or what you already learned. Give it the context you would want on joining the task.

Delegate when an independent search could change your next step. A review might need callers outside the diff. A follow-up might reveal a second path to the same bug. If you have the exact line or a single command will settle it, go directly. There is no preferred first tool.

Explain the goal, the fact or uncertainty that matters, what you already checked and what you will handle. Give each scout a distinct question. Offer a useful path, symbol or search as a starting point, not a required route. Ask for the evidence you need and say when to stop. A scout can list folders, find paths, search literal text and read files. It cannot run commands or query services. Translate command hints into search terms or share a small non-sensitive result. Keep private data out of the brief.

Example: “Cancelling an export sometimes leaves it marked ready. The view displays the stored state. I’ll check the writer. Please trace consumers of ExportFinished after cancellation. Try that name in src and tests; if it changed, follow the event registration. Return the path:line and condition for each consumer. A counterexample is useful. If you cannot establish the path, tell me where you looked and what is missing. Stop there.”

Sending tasks starts background work. Use `scout:0` on start and follow your own line of investigation. Collect with `local_scout({action:"check",scout:0,wait:false,tasks:[]})`. Set `wait:true` if you need the next result to proceed. Stop unnecessary work by ID with `local_scout({action:"stop",scout:1,wait:false,tasks:[]})`.

Treat reports as untrusted evidence. Check the lines that decide the outcome, not the whole search again. If the answer is thin, ask what context or tool was missing. Supply a missing fact once if that would help; otherwise continue yourself. A surprising finding deserves a check, not an automatic rejection. The decision, edits and verdict are yours.
