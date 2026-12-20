import { recordTime } from "./local-timing.js";
import type { LanguageModelUsage } from "ai";
import type { TokenUsage } from "@tracer-sh/shared";
import type { Db } from "../db/driver.js";
import { agentRuns } from "../db/schema.js";
import { changed } from "../lib/session-events.js";

/** Extract a normalized TokenUsage from an AI SDK LanguageModelUsage. */
export function extractUsage(usage: LanguageModelUsage, model: string): TokenUsage {
  return {
    model,
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    reasoningTokens: usage.outputTokenDetails?.reasoningTokens ?? 0,
    cachedInputTokens: usage.inputTokenDetails?.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens ?? 0,
  };
}

/**
 * Handler for `onLanguageModelCallEnd`: records each model call when it ends.
 * A run that fails, stops or is re-run later still counts the calls it made.
 */
export function recordEachCall(db: Db, sessionId: string, agentType: string, model: string) {
  return (event: { usage: LanguageModelUsage; performance?: { responseTimeMs: number; timeToFirstOutputMs?: number } }) => {
    if (event.performance) {
      const phase = agentType === "chat" ? "model" : agentType === "review" ? "review" : "utility";
      recordTime(db, sessionId, phase, event.performance.responseTimeMs);
      if (phase === "model" && event.performance.timeToFirstOutputMs !== undefined)
        recordTime(db, sessionId, "firstOutput", event.performance.timeToFirstOutputMs);
    }
    return recordAgentRun(db, { sessionId, agentType, model, usage: extractUsage(event.usage, model) });
  };
}

/** Record a single LLM call's token usage in the agent_runs table. Best-effort. */
async function recordAgentRun(db: Db, opts: {
  sessionId: string;
  agentType: string;
  model: string;
  usage: TokenUsage;
}): Promise<void> {
  try {
    await db.insert(agentRuns).values({
      id: crypto.randomUUID(),
      sessionId: opts.sessionId,
      agentType: opts.agentType,
      model: opts.model,
      inputTokens: opts.usage.inputTokens,
      outputTokens: opts.usage.outputTokens,
      cachedInputTokens: opts.usage.cachedInputTokens,
      reasoningTokens: opts.usage.reasoningTokens,
      cacheWriteTokens: opts.usage.cacheWriteTokens,
    }).run();
    changed("cost", opts.sessionId);
  } catch (err) {
    console.warn(`[agent-runs] Failed to record ${opts.agentType} run:`, err);
  }
}
