import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UIMessage } from "ai";
import Database from "better-sqlite3-multiple-ciphers";
import { createNodeDb } from "../db/node-db.js";
import { runSetup } from "../db/setup.js";
import { chatSessions } from "../db/schema.js";
import { queryTool } from "../tools/provider-tool-helpers.js";
import { createToolGate } from "../tools/tool-gate.js";
import { readResultTool, selectObservation } from "../tools/read-result-tool.js";
import { formatNrqlCsv } from "../providers/newrelic/nrql-formatter.js";
import { PosthogProvider } from "../providers/posthog/posthog.provider.js";
import { buildTranscript } from "../agents/utility/review.js";
import { decodeMessages, encodeMessages } from "./messages-codec.js";
import { loadObservation, observationStore, pruneObservations } from "./observations.js";

test("600 rows survive the real tool, checkpoint, restart and scoped read without appearing in a receipt", async t => {
  const dir = mkdtempSync(join(tmpdir(), "observations-"));
  const open = () => {
    const sqlite = new Database(join(dir, "test.db"));
    sqlite.pragma("key = 'synthetic-test-key'");
    return { ...createNodeDb(sqlite), sqlite };
  };
  let local = open();
  t.after(() => { local.sqlite.close(); rmSync(dir, { recursive: true }); });
  await runSetup(local.setupDriver);
  const session = "test";
  await local.db.insert(chatSessions).values({ id: session, title: "test", messages: "[]" }).run();
  const names = new Set(["query"]);
  const store = observationStore(local.db, session, names, []);
  const rows = Array.from({ length: 600 }, (_, i) => ({ n: i + 1, text: "x".repeat(100) + "MARK" + (i + 1) }));
  const kit = createToolGate(4, undefined, store)({ query: queryTool({
    description: "test", queryDescription: "test", collectedQueries: [],
    run: async () => ({ rows, analysis: formatNrqlCsv(rows) }),
  }) }) as any;
  const input = { query: "SELECT *", title: "Test" };
  const output = await kit.query.execute(input, { toolCallId: "obs" });
  const preview = kit.query.toModelOutput({ output }).value;
  assert.match(preview, /Result obs · fetched 600/);
  assert.doesNotMatch(preview, /MARK600/);
  const packed = encodeMessages([{ id: "m", role: "assistant", parts: [
    { type: "tool-query", toolCallId: "obs", input, output, state: "output-available" },
  ] }] as UIMessage[]);
  local.sqlite.close();
  local = open();
  await runSetup(local.setupDriver);
  const history = decodeMessages(packed);
  const restored = observationStore(local.db, session, names, history);
  const excluded = observationStore(local.db, session, new Set(), history);
  assert.equal(await excluded.get("obs"), undefined);
  const denied = readResultTool(new Map([["obs", "excluded preview"]]), excluded) as any;
  assert.deepEqual(await denied.execute({ id: "obs" }), { error: "Saved observation unavailable." });
  assert.equal(await loadObservation(local.db, "other", "obs"), undefined);
  const tool = readResultTool(new Map(), restored) as any;
  for (const n of [100, 201, 600]) {
    const args = { id: "obs", start: n, count: 1, columns: ["text"] };
    const receipt = await tool.execute(args);
    assert.doesNotMatch(JSON.stringify(receipt), /MARK/);
    const { value } = await tool.toModelOutput({ input: args, output: JSON.parse(JSON.stringify(receipt)) });
    assert.ok(value.includes("MARK" + n));
    assert.doesNotMatch(value, /"n":/);
  }
  assert.equal((await restored.list()).length, 1);
  await pruneObservations(local.db, session, []);
  assert.equal(await restored.get("obs"), undefined);
});

test("an exact result can recover oversized cells, array tails, a time slice and an arbitrary character continuation", () => {
  const data = { query: "test", observedAt: 0, coverage: "provider partial", rows: [
    { t: 2, values: Array.from({ length: 51 }, (_, i) => i), text: "x".repeat(2000) + "end" }, { t: 4, text: "other" },
  ] };
  const id = "r";
  const page = selectObservation(data, { id, pageChars: 1000 });
  assert.match(page, /offset=1000/);
  assert.match(selectObservation(data, { id, offset: 1000 }), /end"/);
  assert.match(selectObservation(data, { id, search: "end", columns: ["values"] }), /49,50\]/);
  const slice = selectObservation(data, { id, time: { column: "t", from: 4000, until: 5000, unit: "seconds" } });
  assert.match(slice, /other/);
  assert.doesNotMatch(slice, /"values"/);
});

test("a provider cutoff below LIMIT survives review compaction and saved result reads", async t => {
  const sqlite = new Database(":memory:");
  const original = globalThis.fetch;
  t.after(() => { sqlite.close(); globalThis.fetch = original; });
  const { db, setupDriver } = createNodeDb(sqlite);
  await runSetup(setupDriver);
  await db.insert(chatSessions).values({ id: "s", title: "test", messages: "[]" }).run();
  const provider = new PosthogProvider({ type: "posthog", projectId: "1", apiKey: "test" });
  const store = observationStore(db, "s", new Set(["execute_hogql"]), []);
  const tools = provider.getChatTools({ mode: "direct" }).tools;
  const { execute_hogql } = createToolGate(4, undefined, store)(tools) as any;
  const input = { query: "SELECT id FROM events LIMIT 500" };
  for (const callId of ["hasMore", "has_more", "truncated"]) {
    globalThis.fetch = async () => Response.json({ columns: ["id"], results: [["a".repeat(700)]], [callId]: true });
    const output = await execute_hogql.execute(input, { toolCallId: callId });
    const text = execute_hogql.toModelOutput({ output }).value;
    assert.match(text, /fetched 1, provider partial/);
    const transcript = buildTranscript([], -1, [
      { toolName: "execute_hogql", callId, input, text },
      { toolName: "other", callId: "next", input, text: "b".repeat(200_000) },
    ]);
    assert.match(transcript, /provider partial .*preview only/);
    assert.match(selectObservation((await store.get(callId))!, { id: callId, view: "overview" }), /provider partial/);
    assert.deepEqual(await provider.executeRawQuery(input.query), [{ id: "a".repeat(700) }]);
  }
});
