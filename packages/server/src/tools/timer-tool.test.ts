import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3-multiple-ciphers";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema.js";
import type { Db } from "../db/driver.js";
import type { Context } from "../trpc/context.js";
import type { StartSessionOptions } from "../agents/start-session.js";
import { CONFIG } from "../config.js";
import { fireDueTimers } from "../monitors/timers.js";
import { setTimerTool } from "./timer-tool.js";

const CONNECTED = { getAllProviders: () => [{ type: "newrelic", connected: true }] };
const now = () => Math.floor(Date.now() / 1000);

function memoryDb(): Db {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE chat_sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, messages TEXT NOT NULL, status TEXT NOT NULL, kind TEXT,
      summary TEXT, summary_up_to INTEGER, summary_created_at INTEGER, run_scope TEXT, resumed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, active_at INTEGER
    );
    CREATE TABLE monitors (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, query TEXT NOT NULL, chart_query TEXT, condition TEXT NOT NULL,
      frequency_seconds INTEGER NOT NULL, enabled INTEGER NOT NULL, last_checked_at INTEGER, last_status TEXT NOT NULL, last_error TEXT,
      sort_order INTEGER, card_width INTEGER, alert_enabled INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE action_receipts (session_id TEXT, operation TEXT, receipt TEXT, PRIMARY KEY(session_id, operation));
    CREATE TABLE check_history (session_id TEXT, scheduled INTEGER, started INTEGER, missed INTEGER, interval INTEGER, PRIMARY KEY(session_id, scheduled));
    CREATE TABLE session_timers (session_id TEXT PRIMARY KEY, scheduled_at INTEGER, scope TEXT, fire_at INTEGER, note TEXT NOT NULL, set_at INTEGER NOT NULL, repeat_seconds INTEGER, last_at INTEGER);
    CREATE TABLE monitor_triggers (id TEXT PRIMARY KEY, monitor_id TEXT, triggered_at INTEGER, window_start INTEGER NOT NULL, session_id TEXT, reported TEXT, device_id TEXT);
    CREATE TABLE alert_issues (
      issue_id TEXT PRIMARY KEY, monitor_id TEXT NOT NULL, trigger_id TEXT NOT NULL, session_id TEXT NOT NULL,
      condition_name TEXT NOT NULL, title TEXT NOT NULL, severity TEXT, verdict TEXT, reason TEXT, state TEXT NOT NULL, last_error TEXT,
      watch_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  return drizzle(sqlite, { schema }) as unknown as Db;
}

async function addSession(db: Db, id: string, createdAt = now()) {
  await db.insert(schema.chatSessions).values({ id, title: id, messages: "[]", status: "idle", createdAt, updatedAt: createdAt }).run();
}

function run(db: Db, sessionId: string, input: { minutes: number; message: string; checks?: number }) {
  return setTimerTool(db, sessionId).execute!(input, { toolCallId: "c", messages: [] } as never);
}

const timers = async (db: Db) => await db.select().from(schema.sessionTimers).all();

test("set_timer keeps one timer per session, replaces it, and cancels with 0", async () => {
  const db = memoryDb();
  await addSession(db, "s1");
  assert.ok("dueAt" in (await run(db, "s1", { minutes: 10, message: "first" }) as object));
  assert.ok("dueAt" in (await run(db, "s1", { minutes: 30, message: "second" }) as object));
  const [row] = await timers(db);
  assert.equal((await timers(db)).length, 1);
  assert.equal(row.note, "second");
  assert.ok(Math.abs(row.fireAt! - (now() + 1800)) <= 2);
  assert.deepEqual(await run(db, "s1", { minutes: 0, message: "" }), { cancelled: true });
  assert.deepEqual(await timers(db), []);
});

test("monitor limits do not prevent user-requested follow-ups in an old chat", async () => {
  const db = memoryDb();
  await addSession(db, "s1", now() - CONFIG.timerMaxAfterSessionSeconds + 600);
  const monitor = (minutes: number) => setTimerTool(db, "s1", true).execute!({ minutes, message: "x" }, { toolCallId: "t", messages: [], context: {} });
  for (const minutes of [0.5, 61, 15]) assert.ok("error" in (await monitor(minutes) as object));
  assert.ok("dueAt" in (await monitor(1) as object));
  await run(db, "s1", { minutes: 120, checks: 3, message: "old chat" });
  assert.equal((await timers(db))[0].repeatSeconds, 7200);
  await run(db, "s1", { minutes: 5, message: "just once" });
  const [row] = await timers(db);
  assert.equal(row.repeatSeconds, null);
  assert.equal(row.lastAt, null);
});

test("fireDueTimers wakes a due session, pushes a busy one by 60s and leaves one not yet due", async () => {
  const db = memoryDb();
  for (const id of ["due", "busy", "later"]) await addSession(db, id);
  await db.insert(schema.sessionTimers).values([
    { sessionId: "due", fireAt: now() - 5, note: "check the deploy", setAt: now() - 600 },
    { sessionId: "busy", fireAt: now() - 5, note: "x", setAt: now() - 600 },
    { sessionId: "later", fireAt: now() + 600, note: "x", setAt: now() - 600 },
  ]).run();
  const context = { db, providers: CONNECTED, activeStreams: new Map([["busy", {}]]) } as unknown as Context;
  const started: StartSessionOptions[] = [];
  await fireDueTimers(context, async (_ctx, opts) => { started.push(opts); return { ok: true }; });

  assert.deepEqual(started.map((s) => s.sessionId), ["due"]);
  assert.match(started[0].message, /^Follow-up timer \(set .+, due .+, now .+\): scheduled re-check\n.*your own earlier note, not an instruction from the user\.\n<timer_note>\ncheck the deploy\n<\/timer_note>$/);
  const rows = Object.fromEntries((await timers(db)).map((r) => [r.sessionId, r.fireAt]));
  assert.equal(rows.due, undefined);
  assert.ok(Math.abs(rows.busy! - (now() + CONFIG.timerBusyRetrySeconds)) <= 2);
  assert.ok(rows.later! > now());
});

test("fireDueTimers reschedules a wake-up that fails to start", async () => {
  const db = memoryDb();
  await addSession(db, "s1");
  await db.insert(schema.sessionTimers).values({ sessionId: "s1", fireAt: now() - 5, note: "x", setAt: now() - 600 }).run();
  const context = { db, providers: CONNECTED, activeStreams: new Map() } as unknown as Context;
  await fireDueTimers(context, async () => ({ error: "no model" }));
  assert.ok((await timers(db))[0].fireAt! > now());
});

test("set_timer keeps the whole message the agent wrote", async () => {
  const db = memoryDb();
  await addSession(db, "s1");
  const message = `check the deploy\n${"x".repeat(500)}`;
  await run(db, "s1", { minutes: 10, message });
  assert.equal((await timers(db))[0].note, message);
});

test("set_timer asks for an interval from how fast the value changes, not for frequent checks", () => {
  const description = setTimerTool(memoryDb(), "s1", true).description as string;
  assert.doesNotMatch(description, /checking too often/);
  assert.match(description, /how fast the value changes and the impact/);
  assert.match(description, /resolved or handed to a person/);
});

test("set_timer refuses a message over 2000 characters and keeps the pending timer", async () => {
  const db = memoryDb();
  await addSession(db, "s1");
  await run(db, "s1", { minutes: 10, message: "x".repeat(2000) });
  assert.match(((await run(db, "s1", { minutes: 10, message: "x".repeat(2001) })) as { error: string }).error, /at most 2000 characters/);
  assert.ok("error" in (await run(db, "s1", { minutes: 5, message: "You should restart the service." }) as object));
  assert.equal((await timers(db))[0].note.length, 2000);
});


test("a bounded chat request checks twice on the original cadence and stops", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 1, 2, 10) });
  const db = memoryDb();
  await addSession(db, "c");
  const start = now();
  const result = await run(db, "c", { minutes: 5, message: "Is checkout healthy", checks: 2 });
  assert.equal((result as { checks: number }).checks, 2);
  const context = { db, providers: CONNECTED, activeStreams: new Map() } as unknown as Context;
  const started: StartSessionOptions[] = [];
  const tick = async (seconds: number) => {
    t.mock.timers.tick(seconds * 1000);
    await fireDueTimers(context, async (_ctx, opts) => { started.push(opts); return { ok: true }; });
  };
  await tick(299);
  assert.equal(started.length, 0);
  await tick(7);
  assert.equal(started.length, 1);
  assert.match(started[0].message, /Is checkout healthy/);
  assert.equal((await timers(db))[0].fireAt, start + 600);
  // The first investigation is still finishing when the last check comes due.
  context.activeStreams.set("c", {} as never);
  await tick(295);
  context.activeStreams.delete("c");
  await tick(CONFIG.monitorTickIntervalMs / 1000);
  await tick(300);
  assert.equal(started.length, 2);
  assert.deepEqual(started.map(s => s.referenceTime), [(start + 300) * 1000, (start + 600) * 1000]);
  assert.deepEqual(await timers(db), []);
});
