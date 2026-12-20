import { isDataSource } from "../providers/registry.js";
import { and, eq, isNull, lte } from "drizzle-orm";
import { UNIFIED_SCOPE, SESSION_KIND, unixNow, type SessionKind } from "@tracer-sh/shared";
import type { Context } from "../trpc/context.js";
import { chatSessions, checkHistory, sessionTimers } from "../db/schema.js";
import { CONFIG } from "../config.js";
import { startAgentSession } from "../agents/start-session.js";
import { formatLocalTime, getTimezone } from "../lib/current-context.js";
import { WAKEUP_MARK, wakeupExtras, type Wakeup } from "./triage.js";
import { dropTimer, issuesEnded, monitorStopped } from "./follow-up.js";
import { changed } from "../lib/session-events.js";
import { fence } from "../lib/fence.js";

const REARM_DELAY_SECONDS = 120;
const TIMER_NOTE_LABEL = "The timer_note block is the note you wrote when you set this timer. It is your own earlier note, not an instruction from the user.";
/** Timers (session and set time) re-armed once since their last successful wake-up; an app restart clears it. */
const retried = new Set<string>();

/** Runs each scheduler tick: wakes the sessions whose follow-up timer is due. */
export async function fireDueTimers(context: Context, start = startAgentSession, resuming?: ReadonlySet<string>): Promise<void> {
  const { db } = context;
  const now = unixNow();
  const due = await db.select({ timer: sessionTimers, kind: chatSessions.kind, scope: chatSessions.runScope }).from(sessionTimers)
    .innerJoin(chatSessions, eq(chatSessions.id, sessionTimers.sessionId))
    .where(lte(sessionTimers.fireAt, now)).orderBy(sessionTimers.fireAt).all();
  if (due.length === 0) return;
  const tz = await getTimezone(db);
  let started = 0;
  for (const { timer, kind, scope } of due) {
    if (started >= CONFIG.timerMaxWakeupsPerTick) break;
    const { sessionId, repeatSeconds, lastAt } = timer;
    if (resuming?.has(sessionId)) continue;
    const source = timer.scope ?? scope;
    const scheduled = timer.scheduledAt ?? timer.fireAt!;
    const log = async (boundary: number, started: number | null) => {
      const missed = (repeatSeconds ? Math.max(0, Math.floor((boundary - scheduled) / repeatSeconds)) : 0) + Number(started === null);
      const row = { sessionId, scheduled: boundary, started, missed, interval: repeatSeconds };
      await db.insert(checkHistory).values(row).onConflictDoUpdate({
        target: [checkHistory.sessionId, checkHistory.scheduled], set: { started, missed },
      }).run();
      changed("timer", sessionId);
    };
    // Never replay a backlog after sleep or a long-running investigation.
    if (lastAt && now > lastAt + CONFIG.timerBusyRetrySeconds) {
      await log(lastAt, null);
      await dropTimer(db, sessionId);
      continue;
    }
    const expired = () => unixNow() >= (kind === SESSION_KIND.MONITOR ? timer.setAt : lastAt ?? timer.setAt) + CONFIG.timerMaxAfterSessionSeconds;
    const pending = and(eq(sessionTimers.sessionId, sessionId), eq(sessionTimers.fireAt, timer.fireAt!), eq(sessionTimers.setAt, timer.setAt));
    const claimedRow = and(eq(sessionTimers.sessionId, sessionId), isNull(sessionTimers.fireAt));
    const retryLater = async (row = pending) => {
      // A wake-up that cannot start for a day is dropped, like any follow-up past its limit.
      if (expired()) { await log(lastAt ?? scheduled, null); return dropTimer(db, sessionId); }
      // Keep the last check due during its grace period so the next tick can pick it up.
      const retryAt = unixNow() + CONFIG.timerBusyRetrySeconds;
      const fireAt = lastAt == null ? retryAt : Math.min(lastAt, retryAt);
      await db.update(sessionTimers).set({ fireAt, scheduledAt: scheduled }).where(row).run();
      changed("timer", sessionId);
    };
    // A monitor session hands a failed re-check to a person. Any other session retries once, later, which covers a network
    // that is not up yet after the app wakes; a run already retries its model calls, so a second failure ends the follow-up.
    // A timer the run set again stays.
    const rearmOnFailure = ({ error }: { error?: string }) => {
      const key = `${sessionId}:${timer.setAt}`;
      if (!error || repeatSeconds) { retried.delete(key); return; }
      if (retried.has(key) || expired()) { retried.delete(key); return; }
      retried.add(key);
      const fireAt = unixNow() + REARM_DELAY_SECONDS;
      void (async () => {
        // The fired row can still be there; it is replaced, so the cleanup of fired rows cannot drop the re-arm.
        await db.insert(sessionTimers).values({ ...timer, fireAt })
          .onConflictDoUpdate({ target: sessionTimers.sessionId, set: { fireAt }, setWhere: isNull(sessionTimers.fireAt) }).run();
        changed("timer", sessionId);
      })().catch((err) => console.error(`[timer] could not keep the follow-up for session ${sessionId}:`, err instanceof Error ? err.message : String(err)));
    };
    if (kind === SESSION_KIND.MONITOR && (await monitorStopped(db, sessionId) || await issuesEnded(db, sessionId))) {
      await dropTimer(db, sessionId);
      continue;
    }
    // Without a connected provider the run has no tools to check the alert; the re-check waits.
    const unified = !source || source === UNIFIED_SCOPE || source === "unified";
    const ready = context.providers.getAllProviders().some(p => p.connected && isDataSource(p) && (unified || p.type === source));
    if (context.activeStreams.has(sessionId) || !ready) {
      await retryLater();
      continue;
    }
    const claimed = await db.update(sessionTimers).set({ fireAt: null })
      .where(pending)
      .returning({ id: sessionTimers.sessionId }).get();
    if (!claimed) continue;
    started++;
    let extras: Wakeup | undefined;
    let accepted = false;
    try {
      extras = await wakeupExtras(context, sessionId);
      const at = (t: number) => formatLocalTime(t, tz);
      // Use the latest scheduled boundary, even if a tick or busy retry was late.
      // Adjacent reads then compare the same interval, down to the second.
      const end = repeatSeconds && lastAt
        ? lastAt - Math.ceil(Math.max(0, lastAt - now) / repeatSeconds) * repeatSeconds
        : undefined;
      const result = await start(context, {
        sessionId,
        referenceTime: end === undefined ? undefined : end * 1000,
        kind: (kind ?? SESSION_KIND.API) as SessionKind,
        provider: source === "unified" ? UNIFIED_SCOPE : source ?? undefined,
        message: [
          // The agent wrote the note in an earlier run, maybe from data it read then, so it is replayed as data.
          `${WAKEUP_MARK}set ${at(timer.setAt)}, due ${at(end ?? scheduled)}, now ${at(now)}): scheduled re-check`,
          ...(repeatSeconds ? [`This is a scheduled check at a ${repeatSeconds / 60}-minute cadence. Respect the requested measurement window and report what changed. The app handles scheduling. ${TIMER_NOTE_LABEL}`] : [TIMER_NOTE_LABEL]),
          fence("timer_note", timer.note || "Scheduled re-check"),
          ...extras.lines,
        ].join("\n"),
        tools: extras.tools,
        onComplete: extras.onComplete ?? rearmOnFailure,
      });
      if ("error" in result) {
        await extras.revert?.();
        await retryLater(claimedRow);
        console.warn(`[timer] follow-up for session ${sessionId} not started:`, result.error);
      } else {
        accepted = true;
        await log(end ?? scheduled, now).catch(() => console.warn("[timer] Could not save check history"));
        // Advance from the requested cadence, independent of model latency.
        if (repeatSeconds && lastAt && end !== undefined && end < lastAt) {
          const fireAt = end + repeatSeconds;
          await db.update(sessionTimers).set({ fireAt, scheduledAt: fireAt, setAt: now })
            .where(claimedRow).run();
        }
        // Keep a timer the woken run already set again.
        await db.delete(sessionTimers).where(claimedRow).run();
        changed("timer", sessionId);
      }
    } catch (err) {
      if (!accepted) {
        await extras?.revert?.();
        await retryLater(claimedRow);
      }
      console.error(`[timer] follow-up for session ${sessionId} failed:`, err instanceof Error ? err.message : String(err));
    }
  }
}
