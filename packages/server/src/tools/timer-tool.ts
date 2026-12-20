import { recordOnce } from "../lib/receipts.js";
import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { tool, type Tool } from "ai";
import { unixNow, protectedText, suggestsFix } from "@tracer-sh/shared";
import type { Db } from "../db/driver.js";
import { chatSessions, sessionTimers } from "../db/schema.js";
import { CONFIG } from "../config.js";
import { formatLocalTime, getTimezone } from "../lib/current-context.js";
import { changed } from "../lib/session-events.js";

const NOTE_MAX_CHARS = 2000;

type TimerInput = { minutes: number; message?: string; checks?: number };
type TimerResult = { error: string } | { cancelled: true } | { dueAt: string; checks?: number };

export async function hasPendingTimer(db: Db, sessionId: string): Promise<boolean> {
  return !!await db.select({ id: sessionTimers.sessionId }).from(sessionTimers)
    .where(and(eq(sessionTimers.sessionId, sessionId), isNotNull(sessionTimers.fireAt))).get();
}

export function setTimerTool(db: Db, sessionId: string, monitor = false): Tool<TimerInput, TimerResult> {
  return tool({
    description: monitor ? "Wake this chat later to follow up. Use it only when a follow-up is truly needed (e.g. the value is still changing, a deploy is rolling out). Choose the interval from how fast the value changes and the impact. Set none when the alert is resolved or handed to a person. After a wake-up, set another timer only when the last check showed a change that a further check can resolve, and say that change in the message."
      : "Set, replace or cancel this chat’s follow-up timer when the person requests it. The countdown starts immediately. When the person also asks a question, wait for the answer to be published first. One call schedules the entire series. Each wake reads fresh data.",
    inputSchema: z.object({
      minutes: z.number().nonnegative().describe(monitor
        ? `Minutes from now, ${CONFIG.timerMinMinutes} to ${CONFIG.timerMaxMinutes}. Use 0 to cancel.`
        : "Minutes until the next check and between repeats. Use 0 to cancel."),
      checks: z.number().int().positive().optional().describe("Total future checks. Defaults to one. Repeat only on explicit request."),
      message: z.string().optional().describe(`What to recheck, including the requested scope. No customer data or advice. At most ${NOTE_MAX_CHARS} characters.`),
    }),
    execute: async ({ minutes, message = "", checks = 1 }, options) => {
      if (minutes === 0) {
        const result = await recordOnce(db, sessionId, options, { minutes }, async tx => {
          await tx.delete(sessionTimers).where(eq(sessionTimers.sessionId, sessionId)).run();
          return { cancelled: true as const };
        });
        changed("timer", sessionId);
        return result;
      }
      if (monitor && (minutes < CONFIG.timerMinMinutes || minutes > CONFIG.timerMaxMinutes)) {
        return { error: `minutes must be 0 or ${CONFIG.timerMinMinutes} to ${CONFIG.timerMaxMinutes}` };
      }
      if (protectedText(message) || suggestsFix(message)) return { error: "Use a diagnostic note without private data or advice." };
      if (message.length > NOTE_MAX_CHARS) return { error: `message must be at most ${NOTE_MAX_CHARS} characters` };
      const session = await db.select({ createdAt: chatSessions.createdAt, scope: chatSessions.runScope }).from(chatSessions).where(eq(chatSessions.id, sessionId)).get();
      if (!session) return { error: "This session no longer exists" };
      const limit = session.createdAt + CONFIG.timerMaxAfterSessionSeconds;
      if (monitor && checks > 1) return { error: "Monitor rechecks use a single timer." };
      const setAt = unixNow();
      const interval = Math.round(minutes * 60);
      const fireAt = setAt + interval;
      const end = setAt + interval * checks;
      const zone = await getTimezone(db);
      if (interval < 1 || !Number.isFinite(new Date(end * 1000).getTime())) return { error: "Invalid timer interval or end time." };
      if (monitor && end > limit) {
        return { error: `Too late: follow-ups must fire within ${CONFIG.timerMaxAfterSessionSeconds / 3600}h of the session start (by ${formatLocalTime(limit, zone)})` };
      }
      const row = { fireAt, scheduledAt: fireAt, scope: session.scope, setAt, note: message.trim(), repeatSeconds: checks > 1 ? interval : null, lastAt: checks > 1 ? end : null };
      const result = await recordOnce(db, sessionId, options, { minutes, checks }, async tx => {
        await tx.insert(sessionTimers).values({ sessionId, ...row })
          .onConflictDoUpdate({ target: sessionTimers.sessionId, set: row }).run();
        return { dueAt: formatLocalTime(fireAt, zone), ...(checks > 1 && { checks }) };
      });
      changed("timer", sessionId);
      return result;
    },
  });
}
