import { clientMessages } from "../../lib/public-messages.js";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, isNotNull, desc, notLike, and, ne, sql } from "drizzle-orm";
import type { UIMessage } from "ai";
import {
  SESSION_PREFIX,
  DEFAULT_SESSION_TITLE,
  unixNow,
  compactionUpTo,
  isAnalysisMessage,
  splitAtAnalysis,
} from "@tracer-sh/shared";
import { CONFIG } from "../../config.js";
import { publicProcedure, router } from "../trpc.js";
import { runInTransaction } from "../../db/driver.js";
import { chatSessions, agentRuns, monitorTriggers, sessionTimers } from "../../db/schema.js";
import { generateSessionSummary } from "../../agents/utility/summary.js";
import { sessionChanged, sessionChanges } from "../../lib/session-events.js";
import { decodeMessages, encodeMessages } from "../../lib/messages-codec.js";

const recurringChecks = (id: string) =>
  and(eq(sessionTimers.sessionId, id), isNotNull(sessionTimers.repeatSeconds));

// The provider entries label the rows the removed provider sub-agents wrote.
const AGENT_TYPE_LABELS: Record<string, string> = {
  chat: "Chat",
  newrelic: "New Relic sub-agent",
  gcp: "GCP sub-agent",
  posthog: "PostHog sub-agent",
  title: "Title gen",
  memory: "Memory",
  summary: "Compaction",
  review: "Conclusion review",
};

// Matches the expression of idx_sessions_active, so the list reads that index alone.
const activeAt = sql<number>`coalesce(${chatSessions.activeAt}, ${chatSessions.updatedAt})`;

export const sessionsRouter = router({
  list: publicProcedure.query(async ({ ctx }) => {
    return (await ctx.db
      .select({
        id: chatSessions.id,
        title: chatSessions.title,
        status: chatSessions.status,
        kind: chatSessions.kind,
        activeAt,
        fireAt: sessionTimers.fireAt,
        setAt: sessionTimers.setAt,
      })
      .from(chatSessions)
      .leftJoin(sessionTimers, eq(sessionTimers.sessionId, chatSessions.id))
      .where(notLike(chatSessions.id, `${SESSION_PREFIX.MONITORS}%`))
      .orderBy(desc(activeAt))
      .limit(CONFIG.sessionListLimit)
      .all())
      .map(({ fireAt, setAt, ...s }) => ({
        ...s,
        titlePending: s.title === DEFAULT_SESSION_TITLE,
        timer: fireAt && setAt ? { fireAt, setAt } : null,
      }));
  }),

  getTitle: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const row = await ctx.db
        .select({ title: chatSessions.title })
        .from(chatSessions)
        .where(eq(chatSessions.id, input.id))
        .get();
      if (!row) return null;
      return { title: row.title, titlePending: row.title === DEFAULT_SESSION_TITLE };
    }),

  get: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const row = await ctx.db
        .select()
        .from(chatSessions)
        .where(eq(chatSessions.id, input.id))
        .get();
      if (!row) return null;
      // Raw JSON string: superjson-walking a large message tree blocks the event loop; the client parses it.
      return {
        id: row.id, title: row.title, status: row.status, kind: row.kind, messagesJson: JSON.stringify(clientMessages(decodeMessages(row.messages))), updatedAt: row.updatedAt,
        summary: row.summary, summaryUpTo: row.summaryUpTo, summaryCreatedAt: row.summaryCreatedAt,
      };
    }),

  /** The session's pending follow-up timer; a fired one is not shown. */
  timer: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const row = await ctx.db.select({ fireAt: sessionTimers.fireAt, setAt: sessionTimers.setAt, note: sessionTimers.note, repeat: sessionTimers.repeatSeconds })
        .from(sessionTimers).where(eq(sessionTimers.sessionId, input.id)).get();
      return row?.fireAt ? { fireAt: row.fireAt, setAt: row.setAt, note: row.note, ...(row.repeat && { repeat: row.repeat }) } : null;
    }),

  cancelChecks: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.delete(sessionTimers).where(recurringChecks(input.id)).run();
      sessionChanged(input.id);
    }),

  getCost: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({
          agentType: agentRuns.agentType,
          model: agentRuns.model,
          input: sql<number>`SUM(${agentRuns.inputTokens})`,
          output: sql<number>`SUM(${agentRuns.outputTokens})`,
          cached: sql<number>`SUM(${agentRuns.cachedInputTokens})`,
          cacheWrite: sql<number>`SUM(${agentRuns.cacheWriteTokens})`,
          reasoning: sql<number>`SUM(${agentRuns.reasoningTokens})`,
        })
        .from(agentRuns)
        .where(eq(agentRuns.sessionId, input.id))
        .groupBy(agentRuns.agentType, agentRuns.model)
        .all();

      const agents = rows.map((r) => ({
        label: AGENT_TYPE_LABELS[r.agentType] ?? r.agentType,
        model: r.model,
        input: r.input ?? 0,
        output: r.output ?? 0,
        cached: r.cached ?? 0,
        cacheWrite: r.cacheWrite ?? 0,
        reasoning: r.reasoning ?? 0,
      }));

      return { agents };
    }),

  onChange: publicProcedure.subscription(async function* ({ signal }) {
    for await (const id of sessionChanges(signal)) yield { id };
  }),

  markViewed: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Only transition "done" → "idle". Never overwrite "streaming" status.
      await ctx.db
        .update(chatSessions)
        .set({ status: "idle" })
        .where(and(eq(chatSessions.id, input.id), ne(chatSessions.status, "streaming")))
        .run();
      sessionChanged(input.id);
      return { success: true };
    }),

  delete: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.activeStreams.has(input.id)) {
        throw new TRPCError({ code: "CONFLICT", message: "Cannot delete while a response is in progress" });
      }
      await runInTransaction(ctx.db, async (tx) => {
        await tx.delete(chatSessions).where(eq(chatSessions.id, input.id)).run();
        // Keep the firing in monitor history; it just loses its session link.
        await tx.update(monitorTriggers).set({ sessionId: null }).where(eq(monitorTriggers.sessionId, input.id)).run();
      });
      sessionChanged(input.id);
      return { success: true };
    }),

  truncateMessages: publicProcedure
    .input(z.object({ id: z.string(), keepCount: z.number().int().min(0) }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.activeStreams.has(input.id)) {
        throw new TRPCError({ code: "CONFLICT", message: "Cannot truncate while a response is in progress" });
      }
      const row = await ctx.db
        .select({ messages: chatSessions.messages, summaryUpTo: chatSessions.summaryUpTo })
        .from(chatSessions)
        .where(eq(chatSessions.id, input.id))
        .get();
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Session not found" });
      let messages: unknown[];
      try {
        messages = decodeMessages(row.messages);
      } catch {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Session messages are corrupted" });
      }
      const truncated = messages.slice(0, input.keepCount);
      const removedCheck = (messages.slice(input.keepCount) as UIMessage[]).some(
        m => m.parts.some(p => p.type === "tool-set_timer" && p.state === "output-available"),
      );

      // A summary whose source prefix was truncated into no longer maps to the
      // history — clear it so full context is used again. A kept analysis
      // boundary stays visible at summaryUpTo but its working section fed the
      // summary, so the source range runs one past it: deleting that message
      // (keepCount === summaryUpTo) is also stale.
      const keptAnalysisBoundary =
        row.summaryUpTo != null &&
        isAnalysisMessage((messages[row.summaryUpTo] ?? { role: "" }) as Parameters<typeof isAnalysisMessage>[0]);
      const sourceUpTo = row.summaryUpTo != null ? row.summaryUpTo + (keptAnalysisBoundary ? 1 : 0) : 0;
      const summaryStale = row.summaryUpTo != null && input.keepCount < sourceUpTo;

      // A run may have started during the read above; nothing awaits between this check and the write.
      if (ctx.activeStreams.has(input.id)) {
        throw new TRPCError({ code: "CONFLICT", message: "Cannot truncate while a response is in progress" });
      }
      await ctx.db
        .update(chatSessions)
        .set({
          messages: encodeMessages(truncated as UIMessage[]),
          updatedAt: unixNow(),
          ...(summaryStale ? { summary: null, summaryUpTo: null, summaryCreatedAt: null } : {}),
        })
        .where(eq(chatSessions.id, input.id))
        .run();
      if (removedCheck) await ctx.db.delete(sessionTimers).where(recurringChecks(input.id)).run();
      sessionChanged(input.id);
      return { success: true, summaryCleared: summaryStale };
    }),

  compact: publicProcedure
    .input(z.object({ id: z.string(), upToIndex: z.number().int().min(0) }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.db
        .select()
        .from(chatSessions)
        .where(eq(chatSessions.id, input.id))
        .get();
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Session not found" });
      if (row.status === "streaming" || ctx.activeStreams.has(input.id)) {
        throw new TRPCError({ code: "CONFLICT", message: "Cannot compact while a response is in progress" });
      }

      let messages: UIMessage[];
      try {
        messages = decodeMessages(row.messages);
      } catch {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Session messages are corrupted" });
      }

      const boundaryIdx = input.upToIndex;
      if (boundaryIdx >= messages.length) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Message not found in session" });
      }
      // Boundaries sit after a completed exchange — a user-message boundary
      // would split a request from its answer.
      if (messages[boundaryIdx].role !== "assistant") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Can only compact up to an assistant message" });
      }

      // An analysis boundary message stays visible — its distilled analysis
      // section is kept verbatim in the conversation. Its working section
      // (tool calls, intermediate text) is still folded into the summary, and
      // base-agent drops it from the model input in favor of the summary.
      const summaryUpTo = compactionUpTo(messages, boundaryIdx);
      if (summaryUpTo == null) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "There are no messages to summarize before the analysis" });
      }
      const keptAnalysis = isAnalysisMessage(messages[boundaryIdx]);

      // Incremental re-compaction: when an earlier summary exists and the new
      // boundary is later, summarize prior summary + the delta segment.
      // Otherwise re-summarize everything from the originals.
      const incremental = !!row.summary && row.summaryUpTo != null && row.summaryUpTo < summaryUpTo;
      const segment = messages.slice(incremental ? row.summaryUpTo! : 0, boundaryIdx + 1);
      if (incremental) {
        // A kept-analysis boundary heading the delta was already folded into
        // the prior summary except for its analysis section — feed only that.
        const head = segment[0];
        if (isAnalysisMessage(head)) {
          const split = splitAtAnalysis(head.parts);
          if (split) segment[0] = { ...head, parts: split.analysis };
        }
      }
      if (keptAnalysis) {
        const last = segment[segment.length - 1];
        const split = splitAtAnalysis(last.parts);
        if (split) segment[segment.length - 1] = { ...last, parts: split.before };
      }
      const result = await generateSessionSummary(ctx.db, {
        sessionId: input.id,
        priorSummary: incremental ? row.summary! : undefined,
        messages: segment,
        keptAnalysis,
      });
      if ("error" in result) {
        throw new TRPCError({
          code: result.config ? "PRECONDITION_FAILED" : "INTERNAL_SERVER_ERROR",
          message: result.error,
        });
      }

      // The LLM call above can take a long time; re-validate before writing so
      // a truncation/edit/stream that landed mid-generation can't end up with a
      // summary boundary that no longer matches the stored history. A stream
      // that merely appended messages keeps the prefix intact and is fine.
      const fresh = await ctx.db
        .select({ messages: chatSessions.messages, status: chatSessions.status })
        .from(chatSessions)
        .where(eq(chatSessions.id, input.id))
        .get();
      // Guard everything the summary was built from. For an analysis boundary
      // summaryUpTo is boundaryIdx (the message stays visible), but its working
      // section fed the summary, so the source range runs through boundaryIdx+1.
      const sourceUpTo = boundaryIdx + 1;
      let prefixUnchanged = false;
      if (fresh && fresh.status !== "streaming" && !ctx.activeStreams.has(input.id)) {
        if (fresh.messages === row.messages) prefixUnchanged = true;
        else {
          try {
            const freshMessages: UIMessage[] = decodeMessages(fresh.messages);
            prefixUnchanged =
              JSON.stringify(freshMessages.slice(0, sourceUpTo)) ===
              JSON.stringify(messages.slice(0, sourceUpTo));
          } catch { /* treat as changed */ }
        }
      }
      if (!prefixUnchanged) {
        throw new TRPCError({ code: "CONFLICT", message: "The conversation changed while the summary was being generated — try again" });
      }

      const summary = result.summary;
      const summaryCreatedAt = unixNow();
      // Deliberately leaves updatedAt alone — compaction shouldn't reorder the sidebar.
      await ctx.db
        .update(chatSessions)
        .set({ summary, summaryUpTo, summaryCreatedAt })
        .where(eq(chatSessions.id, input.id))
        .run();
      return { summary, summaryUpTo, summaryCreatedAt };
    }),

  updateSummary: publicProcedure
    .input(z.object({ id: z.string(), summary: z.string().trim().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.db
        .select({ summaryUpTo: chatSessions.summaryUpTo })
        .from(chatSessions)
        .where(eq(chatSessions.id, input.id))
        .get();
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Session not found" });
      // summary/summaryUpTo are written as a pair — never resurrect summary
      // text after the boundary was cleared (e.g. by a truncation elsewhere).
      if (row.summaryUpTo == null) {
        throw new TRPCError({ code: "CONFLICT", message: "The summary no longer exists" });
      }
      await ctx.db
        .update(chatSessions)
        .set({ summary: input.summary })
        .where(eq(chatSessions.id, input.id))
        .run();
      return { success: true };
    }),

  clearSummary: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(chatSessions)
        .set({ summary: null, summaryUpTo: null, summaryCreatedAt: null })
        .where(eq(chatSessions.id, input.id))
        .run();
      return { success: true };
    }),
});
