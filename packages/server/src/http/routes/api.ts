import { providerRead } from "../../tools/tool-gate.js";
import type { Context as HonoContext, Hono } from "hono";
import { z } from "zod";
import { and, eq, gte, sql } from "drizzle-orm";
import type { UIMessage } from "ai";
import { SESSION_KIND, unixNow } from "@tracer-sh/shared";
import type { Context } from "../../trpc/context.js";
import { agentRuns, chatSessions } from "../../db/schema.js";
import { SESSION_BUSY } from "../../agents/base-agent.js";
import { startAgentSession } from "../../agents/start-session.js";
import { answerReview, extractAnalysis } from "../../agents/analysis.js";
import { decodeMessages } from "../../lib/messages-codec.js";

const MAX_MESSAGE_CHARS = 1_000_000;

const analyzeBody = z.object({
  message: z.string().max(MAX_MESSAGE_CHARS).optional(),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine((id) => !id.startsWith("__"), "reserved session id").nullish(),
  provider: z.string().trim().min(1).nullish(),
  mode: z.enum(["investigate", "direct"]).default("investigate"),
});

/** Direct mode: the message is the provider's own query, run as given; the raw result comes back with no model and no session. */
async function runDirect(c: HonoContext, context: Context, query: string, provider: string | null | undefined) {
  await context.providers.whenLoaded(provider ?? undefined);
  const all = context.providers.getAllProviders().filter((p) => p.connected);
  const chosen = provider ? all.find((p) => p.type === provider) : all.length === 1 ? all[0] : undefined;
  if (!chosen) {
    const names = all.map((p) => p.type).join(", ") || "none connected";
    return c.json({ status: "error", error: provider ? `provider "${provider}" is not connected (connected: ${names})` : `\`provider\` is required in direct mode (connected: ${names})` }, 400);
  }
  if (chosen.type !== "newrelic" && chosen.type !== "posthog") {
    return c.json({ status: "error", error: "Direct queries support New Relic and PostHog only." }, 400);
  }
  try {
    return c.json({ status: "done", mode: "direct", provider: chosen.type, result: await providerRead(chosen, c.req.raw.signal, () => chosen.executeRawQuery(query, c.req.raw.signal)) });
  } catch (err) {
    return c.json({ status: "error", mode: "direct", provider: chosen.type, error: err instanceof Error ? err.message : String(err) }, 502);
  }
}

/**
 * Headless analysis API for other local agents (e.g. Claude Code). Runs the same
 * investigation agent as the web UI, but blocks until completion and returns only
 * the final analysis message as JSON. Sessions are tagged `kind: "api"` so they
 * appear in their own sidebar group and can be resumed by passing `sessionId`.
 * With `mode: "direct"` it runs the given query on one provider and returns the raw result instead.
 */
export function registerApiRoutes(app: Hono, context: Context): void {
  app.post("/api/v1/analyze", async (c) => {
    const parsed = analyzeBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ status: "error", error: "invalid request body" }, 400);
    }
    const body = parsed.data;
    const message = body.message?.trim() ?? "";
    if (!message) {
      return c.json({ status: "error", error: "`message` is required" }, 400);
    }

    if (body.mode === "direct") {
      if (body.sessionId) return c.json({ status: "error", error: "Direct mode does not use sessions." }, 400);
      return runDirect(c, context, message, body.provider);
    }

    const sessionId = body.sessionId ?? crypto.randomUUID();
    const startedAt = unixNow();

    const result = await startAgentSession(context, {
      sessionId,
      kind: SESSION_KIND.API,
      message,
      provider: body.provider ?? undefined,
    });

    if ("error" in result) {
      const status = result.error === SESSION_BUSY ? 409 : 400;
      return c.json({ sessionId, status: "error", error: result.error }, status);
    }

    // The broadcaster finishes only after final messages are persisted, on success, error and abort alike.
    const active = context.activeStreams.get(sessionId);
    if (active) await new Promise<void>((resolve) => active.broadcaster.onDone(resolve));

    const row = await context.db
      .select()
      .from(chatSessions)
      .where(eq(chatSessions.id, sessionId))
      .get();

    let finalMessages: UIMessage[] = [];
    try {
      finalMessages = row ? decodeMessages(row.messages) : [];
    } catch {
      // fall through to empty
    }

    // Every model call of this request, retried attempts and the title included; the reply holds only its last attempt.
    const lastAssistant = [...finalMessages].reverse().find((m) => m.role === "assistant");
    const model = (lastAssistant as { usage?: { model?: string } } | undefined)?.usage?.model ?? null;
    const totals = await context.db
      .select({
        calls: sql<number>`COUNT(*)`,
        inputTokens: sql<number>`COALESCE(SUM(${agentRuns.inputTokens}), 0)`,
        outputTokens: sql<number>`COALESCE(SUM(${agentRuns.outputTokens}), 0)`,
        reasoningTokens: sql<number>`COALESCE(SUM(${agentRuns.reasoningTokens}), 0)`,
        cachedInputTokens: sql<number>`COALESCE(SUM(${agentRuns.cachedInputTokens}), 0)`,
        cacheWriteTokens: sql<number>`COALESCE(SUM(${agentRuns.cacheWriteTokens}), 0)`,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.sessionId, sessionId), gte(agentRuns.createdAt, startedAt)))
      .get();
    const { calls, ...tokens } = totals ?? { calls: 0 };
    const usage = calls > 0 ? { model, ...tokens } : null;

    const { analysis, queries } = extractAnalysis(finalMessages);

    return c.json({
      sessionId,
      status: row?.status ?? "done",
      analysis,
      review: answerReview(finalMessages),
      queries,
      usage,
      model,
    });
  });
}
