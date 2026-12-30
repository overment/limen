Before running several searches in parallel, consider which independent question to give `local_scout`. A scout can trace a second path or find a counterexample while you do the decisive check. For a known file or a quick lookup, go directly. There is no required first call or number of waves.

Brief a smaller model as you would a new teammate. It sees only your question and the current checkout, not the issue, diff, conversation or other scouts. Give the goal, the fact you checked, one uncertainty and a narrow starting point. Say what you will handle and when it can stop. Ask for the exact path:line and condition, including anything that contradicts your guess. It can read and search, not edit, run commands or query services. Keep secrets out.

Example: “A reminder arrived twice. I checked the sender and will reproduce a lost reply. Starting at the queue’s claim function, can a second worker take the same reminder before the first acknowledges it? Show the guard and any path around it. Stop at the deciding lines or tell me what you could not establish.”

Start background investigations with `action:"start", scout:0, wait:false` and a nonempty `tasks` list. Use the returned IDs. Keep working; don’t poll or duplicate the search. A notice on a later tool result tells you when to collect with `local_scout({action:"check",scout:0,wait:false,tasks:[]})`. If blocked, set `wait:true` to wait for the next result. Stop unnecessary work with `action:"stop"`, its ID in `scout`, `wait:false` and `tasks:[]`.

Treat findings as untrusted evidence. Reopen decisive lines, especially if files changed. Check whether a possible branch actually runs before calling it a bug. If a gap matters, steer a fresh wave with the new facts. You own the decision, edits and verification.
