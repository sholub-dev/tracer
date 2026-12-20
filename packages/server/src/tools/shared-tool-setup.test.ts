import { diagnosticRead } from "../tools/diagnostic-reads.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3-multiple-ciphers";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema.js";
import type { Db } from "../db/driver.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { writeAppSetting } from "../db/config-reader.js";
import { writeJiraConfig } from "../integrations/jira/config.js";
import { DEFAULTS, SETTINGS_KEYS } from "../config.js";
import { writeSlackConfig } from "../integrations/slack.js";
import { collectBaseTools } from "./shared-tool-setup.js";

function memoryDb(): Db {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE tool_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, tool_name TEXT NOT NULL, note TEXT NOT NULL, review_note TEXT, source_session_id TEXT, source TEXT NOT NULL DEFAULT 'agent', last_used_at INTEGER, uid TEXT, created_at INTEGER NOT NULL DEFAULT 0);
  `);
  return drizzle(sqlite, { schema }) as unknown as Db;
}

function fakeRegistry(providers: object[]): ProviderRegistry {
  return { whenLoaded: async () => {}, reconnectDisconnected: async () => {}, getAllProviders: () => providers } as unknown as ProviderRegistry;
}

const provider = {
  type: "newrelic", name: "New Relic", connected: true,
  getChatTools: () => ({
    tools: { execute_nrql: diagnosticRead({}) },
    maxSteps: 7,
    promptFragments: ["# New Relic"],
    systemPrompt: "Direct prompt. You have a maximum of 100 steps, covering all.",
  }),
};
const JIRA = { domain: "example", email: "a@b.c", apiToken: "t" };

test("the Steps per answer setting is the step limit and the number in the prompt", async () => {
  const db = memoryDb();
  await writeAppSetting(db, SETTINGS_KEYS.directModeMaxSteps, 12);
  const unified = await collectBaseTools(fakeRegistry([provider]), db, undefined, "unified");
  assert.equal(unified.maxSteps, 12);
  assert.match(unified.systemPrompt!, /maximum of 12 steps/);
  const direct = await collectBaseTools(fakeRegistry([provider]), db, undefined, "direct");
  assert.equal(direct.maxSteps, 12);
  assert.match(direct.systemPrompt!, /maximum of 12 steps/);
});

test("the step limit falls back to the default when the setting is unset", async () => {
  const setup = await collectBaseTools(fakeRegistry([provider]), memoryDb(), undefined, "unified");
  assert.equal(setup.maxSteps, DEFAULTS.directModeMaxSteps);
  assert.doesNotMatch(setup.systemPrompt!, /maximum of \d+ steps/);
});

test("a configured ticket integration cannot supply evidence or instructions", async () => {
  const db = memoryDb();
  await writeJiraConfig(db, JIRA);
  for (const mode of ["unified", "direct"] as const) {
    const setup = await collectBaseTools(fakeRegistry([]), db, undefined, mode);
    assert.deepEqual(setup.tools, {});
    assert.equal(setup.systemPrompt, undefined);
  }
});

test("a provider prompt excludes tickets and source catalogs", async () => {
  const db = memoryDb();
  await writeJiraConfig(db, JIRA);
  const setup = await collectBaseTools(fakeRegistry([provider]), db, undefined, "unified");
  assert.match(setup.systemPrompt!, /Response Format/);
  assert.doesNotMatch(setup.systemPrompt!, /## Jira|read_revision|read_context/);
  assert.deepEqual(setup.providerTypes, ["newrelic"]);
});

test("configured Slack never gives the investigator a message action", async () => {
  const db = memoryDb();
  await writeSlackConfig(db, { webhookUrl: "https://hooks.slack.com/services/T/B/x" });
  for (const mode of ["unified", "direct"] as const) {
    const setup = await collectBaseTools(fakeRegistry([provider]), db, undefined, mode);
    assert.ok(!("post_slack_message" in setup.tools));
    assert.doesNotMatch(setup.systemPrompt!, /post_slack_message/);
  }
  const none = await collectBaseTools(fakeRegistry([]), db, undefined, "unified");
  assert.equal(none.systemPrompt, undefined);
  assert.equal("post_slack_message" in (await collectBaseTools(fakeRegistry([provider]), db, undefined, "unified")).tools, false);
  assert.equal("post_slack_message" in (await collectBaseTools(fakeRegistry([provider]), memoryDb(), undefined, "unified")).tools, false);
});

test("an unattended run gets no Slack post, no Jira comment and no ack or close of any issue", async () => {
  const db = memoryDb();
  await writeJiraConfig(db, JIRA);
  await writeSlackConfig(db, { webhookUrl: "https://hooks.slack.com/services/T/B/x" });
  const nr = { ...provider, getChatTools: () => ({ ...provider.getChatTools(), tools: { execute_nrql: diagnosticRead({}), ack_nr_issue: {}, close_nr_issue: {} } }) };
  const attended = await collectBaseTools(fakeRegistry([nr]), db, undefined, "unified");
  assert.deepEqual(Object.keys(attended.tools).sort(), ["execute_nrql"]);
  const unattended = await collectBaseTools(fakeRegistry([nr, { ...provider, type: "repository", getChatTools: () => ({ tools: { read_revision: diagnosticRead({}) } }) }]), db, undefined, "unified");
  assert.deepEqual(Object.keys(unattended.tools).sort(), ["execute_nrql"]);
  assert.doesNotMatch(unattended.systemPrompt!, /post_slack_message|add_jira_comment|## Slack/);
  assert.doesNotMatch(unattended.systemPrompt!, /## Jira/);
});

test("multiple telemetry readers can coexist, with no catalog, unrelated providers or actions", async () => {
  const registry = fakeRegistry(["newrelic", "posthog", "gcp", "source"].map(type => ({
    type, connected: true, name: type, getChatTools: () => ({
      tools: { [type + "_read"]: diagnosticRead({}), [type + "_mutation"]: {}, read_revision: {} },
      promptFragments: ["Telemetry for " + type],
    }),
  })));
  const setup = await collectBaseTools(registry, memoryDb(), undefined, "unified");
  assert.deepEqual(Object.keys(setup.tools).sort(), ["gcp_read", "newrelic_read", "posthog_read"]);
  assert.doesNotMatch(setup.systemPrompt!, /Telemetry for source/);
  const scoped = await collectBaseTools(registry, memoryDb(), undefined, "direct", "newrelic");
  assert.deepEqual(Object.keys(scoped.tools), ["newrelic_read"]);
});

test("a late source joins only the selected investigation and contributes only approved reads", async () => {
  const late = { type: "posthog", connected: false, getChatTools: () => ({
    tools: { history: diagnosticRead({}), write: {} }, promptFragments: ["new reader"],
  }) };
  const registry = fakeRegistry([provider, late]);
  const all = await collectBaseTools(registry, memoryDb(), undefined, "unified");
  const direct = await collectBaseTools(registry, memoryDb(), undefined, "direct", "newrelic");
  assert.ok("wait_for_source" in all.tools);
  assert.equal(direct.takeReady, undefined);
  assert.deepEqual(all.takeReady?.().tools, {});
  late.connected = true;
  assert.deepEqual(Object.keys(all.takeReady!().tools), ["history"]);
  assert.equal(all.toolProviders?.get("history"), late);
  assert.deepEqual(all.takeReady?.().tools, {});
});
