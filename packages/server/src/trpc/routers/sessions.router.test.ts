import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3-multiple-ciphers";
import type { UIMessage } from "ai";
import { createNodeDb } from "../../db/node-db.js";
import { runSetup } from "../../db/setup.js";
import { chatSessions, sessionTimers } from "../../db/schema.js";
import { encodeMessages, decodeMessages } from "../../lib/messages-codec.js";
import { CONFIG } from "../../config.js";
import { sessionsRouter } from "./sessions.router.js";

async function caller() {
  const { db, setupDriver } = createNodeDb(new Database(":memory:"));
  await runSetup(setupDriver);
  return { db, api: sessionsRouter.createCaller({ db, activeStreams: new Map() } as never) };
}

const msg = (id: string, role: "user" | "assistant"): UIMessage => ({ id, role, parts: [{ type: "text", text: id }] });

test("truncating a missing or corrupt session throws instead of reporting success", async () => {
  const { db, api } = await caller();
  await assert.rejects(api.truncateMessages({ id: "nope", keepCount: 0 }), /not found/i);
  await db.insert(chatSessions).values({ id: "bad", title: "t", messages: "not a packed value", status: "done" }).run();
  await assert.rejects(api.truncateMessages({ id: "bad", keepCount: 0 }), /corrupted/i);
});

test("truncating keeps the first messages", async () => {
  const { db, api } = await caller();
  await db.insert(chatSessions).values({ id: "s", title: "t", messages: encodeMessages([msg("a", "user"), msg("b", "assistant")]), status: "done" }).run();
  assert.equal((await api.truncateMessages({ id: "s", keepCount: 1 })).success, true);
  const row = await db.select().from(chatSessions).get();
  assert.deepEqual(decodeMessages(row!.messages).map((m) => m.id), ["a"]);
});

test("the session list returns the newest sessions up to the limit", async () => {
  const { db, api } = await caller();
  const total = CONFIG.sessionListLimit + 5;
  await db.insert(chatSessions).values(Array.from({ length: total }, (_, i) => ({ id: `s${i}`, title: "t", messages: "[]", status: "done", updatedAt: i }))).run();
  const list = await api.list();
  assert.equal(list.length, CONFIG.sessionListLimit);
  assert.equal(list[0].id, `s${total - 1}`);
});

test("the session list orders by the last trigger, not by the last write", async () => {
  const { db, api } = await caller();
  await db.insert(chatSessions).values([
    { id: "late-write", title: "t", messages: "[]", status: "done", activeAt: 10, updatedAt: 99 },
    { id: "late-trigger", title: "t", messages: "[]", status: "done", activeAt: 20, updatedAt: 30 },
    { id: "old-row", title: "t", messages: "[]", status: "done", updatedAt: 15 },
  ]).run();
  assert.deepEqual((await api.list()).map((s) => [s.id, s.activeAt]), [["late-trigger", 20], ["old-row", 15], ["late-write", 10]]);
});

test("a blank summary edit is rejected and the stored summary stays", async () => {
  const { db, api } = await caller();
  await db.insert(chatSessions).values({ id: "s", title: "t", messages: encodeMessages([msg("a", "user"), msg("b", "assistant")]), status: "done", summary: "kept", summaryUpTo: 2 }).run();
  await assert.rejects(api.updateSummary({ id: "s", summary: "  \n " }));
  assert.equal((await db.select().from(chatSessions).get())!.summary, "kept");
});

test("the session list carries a pending timer and none for a fired or missing one", async () => {
  const { db, api } = await caller();
  for (const id of ["a", "b", "c"]) await db.insert(chatSessions).values({ id, title: id, messages: encodeMessages([]), status: "idle" }).run();
  await db.insert(sessionTimers).values([
    { sessionId: "a", fireAt: 200, setAt: 100, note: "n" },
    { sessionId: "b", fireAt: null, setAt: 100, note: "n" },
  ]).run();
  const byId = Object.fromEntries((await api.list()).map((s) => [s.id, s.timer]));
  assert.deepEqual(byId, { a: { fireAt: 200, setAt: 100 }, b: null, c: null });
});

test("cancelling or removing a chat request stops repeats without deleting one-shot timers", async () => {
  const { db, api } = await caller();
  const messages = encodeMessages([msg("question", "user"), { ...msg("reply", "assistant"), parts: [{ type: "tool-set_timer", state: "output-available", toolCallId: "t", input: {}, output: { dueAt: "12:00" } }] }]);
  for (const id of ["cancel", "edit", "once"]) {
    await db.insert(chatSessions).values({ id, title: id, messages, status: "idle" }).run();
    await db.insert(sessionTimers).values({
      sessionId: id, fireAt: 400, setAt: 100, note: "n",
      ...(id === "once" ? {} : { repeatSeconds: 300, lastAt: 700 }),
    }).run();
  }
  await api.cancelChecks({ id: "cancel" });
  await api.cancelChecks({ id: "once" });
  await api.truncateMessages({ id: "edit", keepCount: 2 });
  assert.equal((await api.timer({ id: "edit" }))?.fireAt, 400);
  await api.truncateMessages({ id: "edit", keepCount: 1 });
  assert.deepEqual((await db.select().from(sessionTimers)).map(t => t.sessionId), ["once"]);
});
