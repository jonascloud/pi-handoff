# pi-handoff

At Pi's normal compaction boundary, the active model writes a handoff for a colleague starting fresh. Pi still decides when to compact, saves the transcript and resumes the work.

## Install

Requires Node.js 22.19 or newer. Tested with [Pi](https://pi.dev) 1.11.0. Use a GitHub account with read access to the repository:

```sh
pi install git:github.com/jonascloud/pi-handoff
```

If you use SSH for GitHub, install with `pi install git:git@github.com:jonascloud/pi-handoff.git` instead. Run `/reload` in an existing session. Install only one copy: if you already load a local checkout, keep it or remove that registration first.

## Try it

To try a local checkout without installing it, run from the project you want to work in:

```sh
pi -e /absolute/path/to/pi-handoff/index.ts
```

This loads the extension for that process only.

With either setup, use `/compact` or `/compact focus on the design decisions` once the session has enough history. Automatic compaction uses the same hook. Pi still chooses when to trigger it. Do not combine this with another extension that replaces compaction.

Unlike Pi's default compaction, a handoff keeps no raw tail of the conversation. The new context starts with the system checkpoint and one handoff. Messages appended later on the same branch remain visible. To revisit the original context, branch from before the checkpoint. Disabling the extension only affects future compactions.

## What survives

The model sees the full active conversation. Its goal is to help a colleague understand what the user wants and why, build on what is known and recognize what remains open. The model chooses the form and level of detail that best serve that goal. Each handoff replaces the previous one.

The extension separately copies user text since the last final assistant answer, including steering messages, from Pi's edited view. A final answer (`stop` without tool calls) is a mechanical boundary, not a judgment about whether the task actually succeeded. Unresolved work from earlier turns belongs in the prose. Images are not copied verbatim into the new context. Exact text carries across consecutive successful handoffs, not through an intervening native compaction.

The extension rejects a changed conversation while it is generating the handoff. It writes one context-invisible boundary entry just before returning success to Pi. If another hook then cancels, the marker may remain in the journal but does not hide any messages. Other hooks must not switch branches or edit already summarized messages before Pi commits.

## Cost and limits

The extension uses the selected model, thinking level and session ID. Virtual models can route a direct handoff request to a different physical model. It appends an instruction to the active transcript, including system and tool updates. A cache miss can still bill the entire input. Pi's extension API does not expose a cache preflight. The direct model call does not replay other extensions' request-time transformations. Do not use this with extensions that depend on those hooks to redact sensitive content.

The extension requests at most 8,192 output tokens, including reasoning. Enforcement depends on the provider. On overflow recovery, insufficient estimated headroom, or a transcript containing blocked images, Pi's native compaction handles the request instead. After a handoff attempt, failures cancel compaction rather than starting a second summary. Pi can still continue the agent loop after a cancelled threshold compaction.

To inspect successful handoffs without printing messages, run this against the session JSONL file shown by `/session`. Failed attempts leave no handoff entry, so these numbers cannot tell you how often requests time out.

```sh
jq -c 'select(.type == "compaction" and .details.handoffDurationMs != null) |
  {timestamp, ms: .details.handoffDurationMs, modelUsage: (.usage |
    (.input + .cacheRead + .cacheWrite) as $total |
    {input, cacheRead, cacheWrite, output, estimatedUSD: .cost.total,
     cacheHitPercent: (if $total > 0 then 100 * .cacheRead / $total else null end)})}' session.jsonl
```

## Development

Tested with Pi 1.11.0. Run `npm ci`, `npm run check` and `npm test`. The tests use Pi's SDK, in-memory sessions and simulated provider, plus its offline Codex prompt renderer. They do not measure live cache hits, generation quality or latency.

See [ADR 0001](docs/0001-handoff.md) for the compaction contract.
