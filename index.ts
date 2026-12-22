import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  estimateTokens,
  SettingsManager,
  type ExtensionAPI,
  type SessionEntry,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";

const boundaryType = "pi-handoff:boundary";
const outputLimit = 8192;

const instruction = `Pause the task. Write only a self-contained handoff for a colleague who will continue with a fresh context. Do not call tools or continue the work.

Your goal is to give them a good starting point, not to reconstruct the conversation.

They should understand what the user wants and why, where things stand, and what remains open. They should be able to build on what we have learned, understand the reasoning behind consequential decisions, and recognize what is established, uncertain, or still unexplored.

Use your judgment about what will help them most. Choose the level of detail and form that best convey that understanding, considering what they can readily discover for themselves.

Write a single current handoff that replaces any earlier one. Outstanding user text is carried over separately.

Use concise Markdown in the conversation's language. The handoff may range from a few lines to a few thousand tokens, as the work warrants.`;

// Only the offset is metadata. The text lives once, in the visible checkpoint.
function carriedRequest(projection: SessionProjection): string | undefined {
  const first = projection.entries[0]?.sourceEntry;
  if (first?.type !== "compaction") return;
  const details = first.details;
  if (!details || typeof details !== "object" || !("handoffRequestStart" in details)) return;
  const start = details.handoffRequestStart;
  if (typeof start === "number" && Number.isSafeInteger(start) && start >= 0 && start < first.summary.length) {
    return first.summary.slice(start);
  }
}

// A final assistant answer closes the request. Tool rounds, interruptions and
// additional user guidance do not. Use projected text, never omitted raw entries.
function outstandingText(projection: SessionProjection): string {
  const { messages } = projection;
  const lastAnswer = messages.findLastIndex(m =>
    m.role === "assistant" && m.stopReason === "stop" && !m.content.some(block => block.type === "toolCall")
  );
  const carried = lastAnswer === -1 ? carriedRequest(projection) : undefined;
  const parts = carried ? [carried] : [];
  for (const message of messages.slice(lastAnswer + 1)) {
    if (message.role !== "user") continue;
    if (typeof message.content === "string") {
      parts.push(message.content);
    } else {
      for (const block of message.content) if (block.type === "text") parts.push(block.text);
    }
  }
  return parts.join("\n\n");
}

// Pi can append usage (including a cache refresh) while the model is working.
// Ignore bookkeeping, but not context edits, messages or model changes.
function revision(branch: SessionEntry[]) {
  return branch.findLast(e => e.type !== "usage" && e.type !== "label" && e.type !== "session_info")?.id;
}

export default function handoff(pi: ExtensionAPI) {
  pi.on("session_before_compact", async (event, ctx) => {
    const { signal, preparation, customInstructions } = event;
    if (signal.aborted) return { cancel: true };
    if (event.reason === "overflow") return;

    try {
      const model = ctx.model;
      if (!model) return;
      const session = ctx.sessionManager;
      const sessionId = session.getSessionId();
      const prepared = revision(event.branchEntries);
      const checkRevision = () => {
        if (session.getSessionId() !== sessionId || revision(session.getBranch()) !== prepared) {
          throw new Error("Session changed during handoff");
        }
      };
      // Pi computes the token budget before running any extension hooks.
      checkRevision();
      const prompt = {
        role: "user" as const,
        content: instruction + (customInstructions ? `\n\nAdditional focus: ${customInstructions}` : ""),
        timestamp: Date.now(),
      };
      // Pi's simple provider adapter reserves 4096 tokens when clamping output.
      // Leave tight contexts to native compaction, which can shorten the input.
      const room = model.contextWindow - preparation.tokensBefore - estimateTokens(prompt) - 4096;
      if (room < 1024) return;

      const settings = SettingsManager.inMemory(pi.getSettings());
      const projection = session.buildSessionProjection();
      const messages = convertToLlm(projection.messages);
      if (settings.getBlockImages() && messages.some(m =>
        (m.role === "user" || m.role === "toolResult") &&
        Array.isArray(m.content) && m.content.some(block => block.type === "image")
      )) return;

      // Keep the transcript's system messages, tool declarations and patches in
      // place. The registry calls the model directly; there is no tool executor.
      const retry = settings.getProviderRetrySettings();
      const idle = settings.getHttpIdleTimeoutMs();
      const started = performance.now();
      const response = await ctx.modelRegistry.streamSimple(model, { messages: [...messages, prompt] }, {
        ...retry,
        timeoutMs: retry.timeoutMs ?? (idle || 2_147_483_647),
        websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
        transport: settings.getTransport(),
        sessionId,
        reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
        thinkingBudgets: settings.getThinkingBudgets(),
        maxTokens: Math.min(outputLimit, model.maxTokens > 0 ? model.maxTokens : Infinity, room),
        signal,
      }).result();

      if (signal.aborted) return { cancel: true };
      checkRevision();
      if (response.stopReason !== "stop" || response.content.some(block => block.type === "toolCall")) {
        throw new Error(response.errorMessage || `Incomplete handoff (${response.stopReason})`);
      }
      const text = response.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
      if (!text) throw new Error("Empty handoff");

      const request = outstandingText(projection);
      const prefix = request ? `${text}\n\n## Outstanding user request (verbatim)\n\n` : text;
      const summary = prefix + request;
      const system = getCurrentSystemMessage(messages);
      const checkpoint = (system ? estimateTokens(system) : 0) + estimateTokens({ ...prompt, content: summary });
      if (checkpoint >= model.contextWindow - preparation.settings.reserveTokens) {
        throw new Error("Handoff with the verbatim request would already reach the compaction threshold");
      }
      // Pi commits after all hooks. Keep from this invisible marker, so messages
      // appended by later hooks survive without replaying any summarized turns.
      const parent = session.getLeafId();
      pi.appendEntry(boundaryType);
      const boundary = session.getLeafEntry();
      if (boundary?.type !== "custom" || boundary.customType !== boundaryType || boundary.parentId !== parent) {
        throw new Error("Could not mark the handoff boundary");
      }
      const compaction = {
        summary,
        details: {
          handoffDurationMs: Math.round(performance.now() - started),
          handoffRequestStart: request ? prefix.length : undefined,
        },
        tokensBefore: preparation.tokensBefore,
        usage: response.usage,
        firstKeptEntryId: boundary.id,
      };
      return { compaction };
    } catch (error) {
      // Throwing or returning undefined here would start a second, native summary.
      try {
        if (!signal.aborted) ctx.ui.notify(`Handoff failed: ${error instanceof Error ? error.message : error}`, "error");
      } catch {
        // A failed UI must not change the cancellation decision.
      }
      return { cancel: true };
    }
  });
}
