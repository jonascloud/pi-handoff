# 0001 — Hand off at Pi's compaction boundary

**Status:** Accepted · Root decision

Describe what the next agent should understand rather than ranking kinds of information. An implementation detail may itself explain why a decision was necessary. What the next agent can readily discover is one consideration when choosing how to convey that understanding.

Give the active model the full projected conversation so it can judge what matters without a separate filter for messages or tool results. Each handoff replaces the previous one, with no raw conversation tail. Copy user text since the last final answer separately so a paraphrase cannot replace the assignment. That boundary is observable, not proof of completion: the handoff must still cover unresolved work from earlier turns.

Pi already owns the trigger, branch, persistence, system checkpoint, cancellation and resumption. Use `session_before_compact` and retain nothing from the summarized transcript. Pi commits after all handlers have run. Using the future checkpoint itself as the cut would also hide messages appended by later handlers. Instead, append a context-invisible custom entry after validating the result and use its ID as `firstKeptEntryId`. This protects subsequent appends on the same branch, not retroactive edits or branch switches. A later veto can leave an inert marker; the marker never changes the active context by itself.

A different summary prompt at the head would lose the shared prefix. Append the request instead, preserving the selected model and session routing. The last response's cache usage is not a forecast. Do not probe, switch models heuristically, or run a second summary after failure. Measure the actual usage returned by the provider.
