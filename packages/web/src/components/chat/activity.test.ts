import assert from "node:assert/strict";
import test from "node:test";
import type { UIMessage } from "ai";
import { activityStatus, endsAnswered } from "./activity.js";

const reply = (...parts: object[]) => ({ id: "a", role: "assistant", parts }) as unknown as UIMessage;

test("a reply holds its answer when text follows its last query, even before a trailing tool", () => {
  const q = { type: "tool-execute_nrql", state: "output-available", input: { title: "Errors" } };
  const timer = { type: "tool-set_timer", state: "output-available" };
  assert.equal(endsAnswered(reply(q, { type: "text", text: "Errors are normal." }, timer)), true);
  assert.equal(endsAnswered(reply({ type: "text", text: "Checking." }, q)), false, "ends on a query");
  const analysis = { type: "tool-begin_analysis", state: "output-available" };
  assert.equal(endsAnswered(reply(q, { type: "text", text: "Narration." }, analysis)), false, "a started analysis owes a card");
});

test("the activity line names what runs now, then counts what ran", () => {
  const done = { type: "tool-execute_nrql", state: "output-available", input: { title: "Errors" } };
  const open = { type: "tool-execute_nrql", state: "input-available", input: { title: "Latency" } };
  assert.deepEqual(activityStatus(reply(done, open).parts, true), { label: "New Relic · Latency", effort: "2 tool calls, 1 running · New Relic", running: true });
  assert.deepEqual(activityStatus(reply(done, { type: "reasoning", text: "x" }).parts, true), { label: "Thinking", effort: "1 tool call · New Relic", running: true });
  assert.deepEqual(activityStatus(reply(done, { type: "tool-report_finding", state: "input-streaming" }).parts, true), { label: "Preparing and checking the answer", effort: "1 tool call · New Relic", running: true });
  assert.deepEqual(activityStatus(reply(done, done).parts, false), { label: "2 tool calls · New Relic", effort: "", running: false });
});

test("progress follows results, review and revision without exposing drafts or sensitive titles", () => {
  const done = { type: "tool-execute_nrql", state: "output-available" };
  const report = { type: "tool-report_finding", state: "output-available", input: { answer: "draft" } };
  const label = (...parts: object[]) => activityStatus(reply(...parts, { type: "step-start" }).parts, true).label;
  assert.equal(label(done), "Reviewing results");
  assert.equal(label(done, { type: "tool-begin_analysis" }), "Checking the conclusion");
  assert.equal(label(done, { ...report, output: { recorded: false } }), "Rechecking the evidence");
  assert.equal(label(done, { ...report, output: { recorded: true } }), "Finishing up");
  assert.doesNotMatch(label({ ...done, state: "input-available", input: { title: "Lookup example@example.test" } }), /@/);
});

test("local comparisons and unfamiliar tools do not invent a Google Cloud read", () => {
  const done = (name: string) => ({ type: "tool-" + name, state: "output-available" });
  const local = reply(done("analyze_evidence"), done("new_tool"));
  assert.equal(activityStatus(local.parts, false).label, "2 tool calls");
  assert.equal(activityStatus(reply(...local.parts, done("test_alert")).parts, false).label, "3 tool calls · New Relic");
  assert.match(activityStatus(reply(done("get_trace")).parts, false).label, /Google Cloud/);
});
