import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3-multiple-ciphers";
import { Hono } from "hono";
import { createNodeDb } from "../../db/node-db.js";
import { runSetup } from "../../db/setup.js";
import { ProviderRegistry } from "../../providers/registry.js";
import type { Context } from "../../trpc/context.js";
import { registerApiRoutes } from "./api.js";

async function setup() {
  const { db, setupDriver } = createNodeDb(new Database(":memory:"));
  await runSetup(setupDriver);
  const context: Context = { db, providers: new ProviderRegistry(), activeStreams: new Map() };
  const app = new Hono();
  registerApiRoutes(app, context);
  return async (body: unknown) => {
    const res = await app.request("/api/v1/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { error?: string; sessionId?: string } };
  };
}

test("analyze refuses an oversized message and a session id with an unexpected shape", async () => {
  const post = await setup();
  const invalid = { status: 400, body: { status: "error", error: "invalid request body" } };
  assert.deepEqual(await post({ message: "x".repeat(1_000_001) }), invalid);
  for (const sessionId of ["../x", "a b", "a/b", "__monitors__1", "x".repeat(129), ""]) {
    assert.deepEqual(await post({ message: "why?", sessionId }), invalid, sessionId);
  }
});

test("analyze accepts a UUID session id and a long message", async () => {
  const post = await setup();
  const sessionId = crypto.randomUUID();
  // The schema passes; the run then stops at the missing model key.
  const res = await post({ message: "x".repeat(100_000), sessionId });
  assert.equal(res.body.sessionId, sessionId);
  assert.match(res.body.error ?? "", /api key not configured/i);
});

test("direct mode runs the query as given on the one connected provider and returns the raw result", async () => {
  const { db, setupDriver } = createNodeDb(new Database(":memory:"));
  await runSetup(setupDriver);
  const providers = new ProviderRegistry();
  const seen: string[] = [];
  providers.register({ type: "newrelic", connected: true, executeRawQuery: async (q: string) => { seen.push(q); return [{ count: 3 }]; } } as never);
  providers.register({ type: "posthog", connected: false, executeRawQuery: async () => assert.fail("offline") } as never);
  const app = new Hono();
  registerApiRoutes(app, { db, providers, activeStreams: new Map() });
  const post = async (body: unknown) => {
    const res = await app.request("/api/v1/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  assert.deepEqual(await post({ mode: "direct", message: "SELECT count(*) FROM Transaction" }), { status: 200, body: { status: "done", mode: "direct", provider: "newrelic", result: [{ count: 3 }] } });
  assert.deepEqual(seen, ["SELECT count(*) FROM Transaction"]);
  const missing = await post({ mode: "direct", message: "x", provider: "gcp" });
  assert.equal(missing.status, 400);
  assert.equal((await post({ mode: "direct", message: "x", provider: "posthog" })).status, 400);
  assert.equal((await post({ mode: "direct", message: "x", sessionId: "session" })).status, 400);
  providers.register({ type: "gcp", connected: true, executeRawQuery: async () => assert.fail("MCP") } as never);
  assert.equal((await post({ mode: "direct", message: "x" })).status, 400);
  assert.equal((await post({ mode: "direct", message: "x", provider: "gcp" })).status, 400);
  assert.deepEqual(seen, ["SELECT count(*) FROM Transaction"]);
  assert.match(missing.body.error, /not connected \(connected: newrelic\)/);
});
