import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { InMemoryCredentialStore, InMemoryModelsStore, normalizeContext, type Message } from "@earendil-works/pi-ai";
import { prepareResponsesPrompt } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { fauxAssistantMessage as answer, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  convertToLlm, createAgentSession, DefaultResourceLoader, type ExtensionFactory, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import handoff from "../index.ts";

async function fixture(t: TestContext, {
  threshold = 60_000, maxTokens = 16_384, earlier = [], later = [],
}: { threshold?: number; maxTokens?: number; earlier?: ExtensionFactory[]; later?: ExtensionFactory[] } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, refreshOnCreate: false,
  });
  t.after(() => modelRuntime.dispose());
  const faux = fauxProvider({ models: [{ id: "current", reasoning: true, contextWindow: 65_536, maxTokens }] });
  modelRuntime.registerNativeProvider(faux.provider);
  const manager = SessionManager.inMemory(cwd);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 65_536 - threshold },
    retry: { enabled: false }, cacheWarming: "off", httpIdleTimeoutMs: 42_000,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, extensionFactories: [...earlier, handoff, ...later],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, modelRuntime, model: faux.getModel(), thinkingLevel: "high",
    sessionManager: manager, settingsManager, resourceLoader, tools: ["read"],
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  return { session, manager, faux };
}

test("manual compaction extends the real request prefix, records cache usage and keeps no raw tail", async t => {
  const { session, manager, faux } = await fixture(t);
  let original: Message[] = [];
  let sent: Message[] = [];
  faux.setResponses([
    context => { original = context.messages; return answer("Task completed."); },
    (context, options, _, model) => {
      sent = context.messages;
      assert.equal(model.id, "current");
      assert.equal(options?.sessionId, manager.getSessionId());
      assert.equal(options?.reasoning, "high");
      assert.equal(options?.timeoutMs, 42_000);
      assert.equal(options?.maxTokens, 8192);
      return answer("The design is agreed.");
    },
  ]);
  await session.prompt("Make a decision");
  const before = convertToLlm(manager.buildSessionProjection().messages);
  const result = await session.compact("Focus on tradeoffs");
  assert.ok(original.length > 1);
  assert.deepEqual(sent.slice(0, original.length), original);
  assert.deepEqual(sent.slice(0, -1), before);

  // Check the rendered Codex prefix as well as Pi's provider-neutral messages.
  const model = getBuiltinModel("openai-codex", "gpt-6.3-astra");
  const render = (messages: Message[]) => prepareResponsesPrompt(
    model, normalizeContext({ messages }), new Set([model.provider]), {
      supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages,
      supportsAdditionalTools: model.compat?.supportsAdditionalTools,
      configurationUpdateEffort: "high", effortBaseline: "initial",
    },
  );
  const base = render(original);
  const extended = render(sent);
  assert.deepEqual(extended.input.slice(0, base.input.length), base.input);
  assert.deepEqual(extended.requestTools, base.requestTools);
  assert.equal(extended.requestEffortBaseline, base.requestEffortBaseline);
  assert.match(JSON.stringify(sent.at(-1)), /Focus on tradeoffs/);
  assert.ok(result.usage!.cacheRead > 0);
  assert.equal(result.summary, "The design is agreed.");
  const entry = manager.getLeafEntry();
  assert.ok(entry?.type === "compaction" && entry.fromHook);
  const boundary = manager.getEntry(entry.firstKeptEntryId);
  assert.ok(boundary?.type === "custom" && boundary.customType === "pi-handoff:boundary");
  assert.deepEqual(entry.usage, result.usage);
  assert.ok(entry.details && typeof entry.details === "object" && "handoffDurationMs" in entry.details);
  assert.deepEqual(manager.buildSessionProjection().messages.map(m => m.role), ["system", "compactionSummary"]);
  assert.ok(manager.getBranch().some(e => e.type === "message" && e.message.role === "user"));
});

test("repeated handoffs carry only open projected user text, exactly once, until a final answer", async t => {
  const { session, manager, faux } = await fixture(t);
  const request = "  Keep ‘this’ exactly.\n\nSecond line.  ";
  const removed = manager.appendMessage({ role: "user", content: "omit me", timestamp: 1 });
  manager.appendContextEdit(removed, null);
  const edited = manager.appendMessage({ role: "user", content: "replace me", timestamp: 2 });
  manager.appendContextEdit(edited, { content: request });
  const step = () => {
    manager.appendMessage(answer(fauxToolCall("read", { path: "test" }, { id: "a" }), { stopReason: "toolUse" }));
    manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "a", isError: false,
      content: [{ type: "text", text: "tool output" }], timestamp: 3 });
  };
  step();
  faux.setResponses([
    context => {
      assert.doesNotMatch(JSON.stringify(context.messages), /omit me|replace me/);
      return answer("First");
    }, answer("Second"), answer("Done"),
  ]);
  const first = await session.compact();
  assert.ok(first.summary.endsWith(request));
  manager.appendMessage({ role: "user", content: "One more constraint", timestamp: 4 });
  step();
  const second = await session.compact();
  assert.ok(second.summary.endsWith(`${request}\n\nOne more constraint`));
  assert.equal(second.summary.split(request).length, 2);
  assert.doesNotMatch(second.summary, /First/);
  manager.appendMessage({ role: "user", content: "Anything else?", timestamp: 5 });
  manager.appendMessage(answer("Final answer"));
  assert.equal((await session.compact()).summary, "Done");
});

for (const stopReason of ["toolUse", "stop"] as const) {
  test(`threshold during a tool round (${stopReason}) retains the open request and resumes`, async t => {
    const { session, manager, faux } = await fixture(t, { threshold: 8000 });
    await writeFile(join(manager.getCwd(), "sample.txt"), "fresh evidence in a long line\n".repeat(1500));
    const request = "Check sample.txt and explain the evidence.";
    let handoffInput: Message[] = [];
    let resumed: Message[] = [];
    faux.setResponses([
      answer(fauxToolCall("read", { path: "sample.txt" }), { stopReason }),
      context => { handoffInput = context.messages; return answer("The file contains repeated lines."); },
      context => { resumed = context.messages; return answer("Finished"); },
    ]);
    await session.prompt(request);
    assert.equal(faux.state.callCount, 3);
    assert.match(JSON.stringify(handoffInput.at(-2)), /fresh evidence/);
    assert.match(JSON.stringify(handoffInput.at(-1)), /self-contained handoff/);
    assert.deepEqual(resumed.map(m => m.role), ["system", "user"]);
    assert.match(JSON.stringify(resumed[1]), /The file contains repeated lines/);
    assert.ok(JSON.stringify(resumed[1]).includes(request));
    assert.doesNotMatch(JSON.stringify(resumed[1]), /fresh evidence/);
    assert.equal(manager.getBranch().filter(e => e.type === "compaction" && e.fromHook).length, 1);
  });
}

test("a full window goes straight to Pi's native compaction, not another full-context request", async t => {
  const { session, manager, faux } = await fixture(t);
  manager.appendMessage({ role: "user", content: "Prior work", timestamp: 1 });
  const previous = answer("Done");
  previous.usage = { ...previous.usage, input: 64_000, totalTokens: 64_000 };
  manager.appendMessage(previous);
  manager.appendMessage({ role: "user", content: "Keep me", timestamp: Date.now() });
  faux.setResponses([answer("Native summary")]);
  await session.compact();
  const entry = manager.getLeafEntry();
  assert.ok(entry?.type === "compaction" && !entry.fromHook);
  assert.equal(faux.state.callCount, 1);
});

test("a changed transcript invalidates the prepared budget before a request is sent", async t => {
  const { session, manager, faux } = await fixture(t, {
    earlier: [pi => {
      pi.on("session_before_compact", () => {
        pi.sendMessage({ customType: "late-input", content: "X".repeat(270_000), display: false });
      });
    }],
  });
  faux.setResponses([answer("Initial answer"), answer("Stale checkpoint")]);
  await session.prompt("Start");
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(faux.state.callCount, 1);
  assert.equal(manager.getLeafEntry()?.type, "custom_message");
});

test("a broken UI cannot turn a failed handoff into a native retry", async t => {
  const { session, manager, faux } = await fixture(t);
  let notified = false;
  session.extensionRunner.setUIContext({
    ...session.extensionRunner.getUIContext(),
    notify() { notified = true; throw new Error("UI closed"); },
  });
  faux.setResponses([answer("Initial answer"), answer("partial", { stopReason: "length" }), answer("Native retry")]);
  await session.prompt("Start");
  const leaf = manager.getLeafId();
  await assert.rejects(session.compact(), /cancelled/i);
  assert.ok(notified);
  assert.equal(faux.state.callCount, 2);
  assert.equal(manager.getLeafId(), leaf);
});

test("a later hook's message survives the cut, even though it was not summarized", async t => {
  const { session, manager, faux } = await fixture(t, {
    later: [pi => {
      pi.on("session_before_compact", () => {
        pi.sendMessage({ customType: "notice", content: "Arrived later", display: true }, { triggerTurn: false });
      });
    }],
  });
  faux.setResponses([answer("Initial answer"), answer("Checkpoint")]);
  await session.prompt("Start");
  await session.compact();
  const { messages } = manager.buildSessionProjection();
  assert.deepEqual(messages.map(m => m.role), ["system", "compactionSummary", "custom"]);
  assert.ok(messages[2].role === "custom" && messages[2].content === "Arrived later");
});

test("a later veto leaves the context unchanged even though the marker was written", async t => {
  const { session, manager, faux } = await fixture(t, {
    later: [pi => { pi.on("session_before_compact", () => ({ cancel: true })); }],
  });
  faux.setResponses([answer("Initial answer"), answer("Discarded")]);
  await session.prompt("Start");
  const before = manager.buildSessionProjection().messages;
  await assert.rejects(session.compact(), /cancelled/i);
  assert.deepEqual(manager.buildSessionProjection().messages, before);
  assert.equal(manager.getLeafEntry()?.type, "custom");
});

test("a cache-warming usage record does not invalidate the transcript", async t => {
  const { session, manager, faux } = await fixture(t);
  faux.setResponses([answer("Initial answer"), () => {
    manager.appendUsage("cache_warm", "faux", "current", answer("warm").usage);
    return answer("Still current");
  }]);
  await session.prompt("Start");
  assert.equal((await session.compact()).summary, "Still current");
});

test("unknown model output limit still uses a finite positive handoff budget", async t => {
  const { session, faux } = await fixture(t, { maxTokens: 0 });
  let budget: number | undefined;
  faux.setResponses([answer("Initial answer"), (_, options) => {
    budget = options?.maxTokens;
    return answer("Checkpoint");
  }]);
  await session.prompt("Start");
  await session.compact();
  assert.equal(budget, 8192);
});

test("a handoff cannot discard messages appended while the model was working", async t => {
  const { session, manager, faux } = await fixture(t);
  faux.setResponses([answer("Initial answer"), () => {
    manager.appendMessage({ role: "user", content: "Changed direction", timestamp: Date.now() });
    return answer("Stale checkpoint");
  }]);
  await session.prompt("Start");
  await assert.rejects(session.compact(), /cancelled/i);
  const leaf = manager.getLeafEntry();
  assert.ok(leaf?.type === "message" && leaf.message.role === "user" && leaf.message.content === "Changed direction");
});

test("cancellation reaches the provider and cannot commit a late answer", async t => {
  const { session, manager, faux } = await fixture(t);
  let signal: AbortSignal | undefined;
  faux.setResponses([answer("Initial answer"), (_, options) => {
    signal = options?.signal;
    session.abortCompaction();
    return answer("Too late");
  }]);
  await session.prompt("Start");
  const leaf = manager.getLeafId();
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(signal?.aborted, true);
  assert.equal(manager.getLeafId(), leaf);
  assert.equal(faux.state.callCount, 2);
});

for (const [label, response] of [
  ["truncation", answer("Partial", { stopReason: "length" })],
  ["empty text", answer("  ")],
  ["tool request", answer(fauxToolCall("read", { path: "no" }))],
  ["provider error", answer("", { stopReason: "error", errorMessage: "timeout" })],
] as const) {
  test(`${label} cancels compaction without a second request`, async t => {
    const { session, manager, faux } = await fixture(t);
    faux.setResponses([answer("Initial answer"), response]);
    await session.prompt("Start");
    const leaf = manager.getLeafId();
    await assert.rejects(session.compact(), /cancelled/i);
    assert.equal(manager.getLeafId(), leaf);
    assert.equal(faux.state.callCount, 2);
  });
}
