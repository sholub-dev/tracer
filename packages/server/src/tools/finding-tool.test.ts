import { diagnosticRead } from "./diagnostic-reads.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { findingFromMessages, UNCHECKED_NOTE, findingMarkdown } from "@tracer-sh/shared";
import { WRITE_TOOLS } from "./tool-gate.js";
import { withSessionTools } from "./chat-tools.js";
import { reportFindingTool } from "./finding-tool.js";
import type { Db } from "../db/driver.js";

const valid = {
  kind: "root_cause" as const, verdict: "problem" as const, title: "Pool exhausted by a retry storm", answer: "The pool ran out of connections.",
  explanation: [{ statement: "Pool usage hit 50 of 50 connections.", source: "Pool usage" }, { statement: "Retries rose to 56.3 per second.", source: "Retry rate" }],
  confidence: "likely" as const, unknown: "Who sent the retries.",
};
const call = (input: unknown, state = "output-available") => ({ type: "tool-report_finding", toolCallId: "x", state, input, output: { recorded: true } });
const msgs = (...parts: unknown[]) => [{ parts: parts as { type: string }[] }];

test("findingFromMessages takes the last successful valid call", () => {
  assert.deepEqual(findingFromMessages(msgs(call(valid), call({ ...valid, title: "later" }))), { ...valid, title: "later" });
});

test("a card the check sent back is never the answer", () => {
  const rejected = { ...call({ ...valid, title: "rejected" }), output: { recorded: false, problems: "x", next: "y" } };
  assert.deepEqual(findingFromMessages(msgs(call(valid), rejected)), valid);
  assert.equal(findingFromMessages(msgs(rejected)), null);
});

const query = (id: string, title: string, result: string, output: unknown = { type: "text" as const, value: `<tool_result>\n${result}\n</tool_result>` }, toolName = "execute_nrql") => [
  { role: "assistant" as const, content: [{ type: "tool-call" as const, toolCallId: id, toolName, input: { query: "SELECT 1", title } }] },
  { role: "tool" as const, content: [{ type: "tool-result" as const, toolCallId: id, toolName, output }] },
];
const sentBack = (problems: string, id = "p") => ({
  role: "tool" as const,
  content: [{ type: "tool-result" as const, toolCallId: id, toolName: "report_finding", output: { type: "json" as const, value: { recorded: false, problems, next: "n" } } }],
});
const turn = () => [
  { role: "user" as const, content: "why?" },
  ...query("a", "Pool usage", "used,max\n50,50"),
  ...query("b", "Retry rate", "perSecond\n56.33"),
];
const ask = (card: unknown, messages: unknown[], originals = new Map<string, string>(), from = 0) =>
  (reportFindingTool({ originals, turnFrom: () => from }) as any).execute(card, { messages, toolCallId: "t" });

test("a card whose sources are in this turn is recorded", async () => {
  assert.deepEqual(await ask(valid, turn()), { recorded: true });
});

test("a source that is not the title of a successful query is sent back", async () => {
  const card = { ...valid, explanation: [{ statement: "Pool usage hit 50 of 50.", source: "Pool stats" }, valid.explanation[1]] };
  const out = await ask(card, turn());
  assert.equal(out.recorded, false);
  assert.match(out.problems, /"Pool stats" is not the title/);
  const failed = [{ role: "user" as const, content: "why?" }, ...query("a", "Pool usage", "boom", { type: "text", value: "Error: timeout" }), ...query("b", "Retry rate", "56.33")];
  assert.match((await ask(valid, failed)).problems, /"Pool usage" is not the title/);
});

test("revisions can progress after multiple drafts but cannot repeat the same error indefinitely", async () => {
  const bad = { ...valid, explanation: [{ statement: "Nothing here.", source: "No such query" }] };
  const first = await ask(bad, turn());
  assert.equal(first.recorded, false);
  const different = [...turn(), sentBack("first issue"), sentBack("another issue", "q")];
  assert.equal((await ask(bad, different)).recorded, false);
  const repeated = [...different, sentBack(first.problems, "r")];
  assert.match((await ask(bad, repeated)).unchecked, /No such query/);
  assert.equal((await ask(bad, [...repeated, ...query("new", "More data", "42")])).recorded, false);
});

test("a query tool with no title or a write tool is not a source", async () => {
  const write = [
    { role: "assistant" as const, content: [{ type: "tool-call" as const, toolCallId: "w", toolName: "close_nr_issue", input: { title: "Pool usage" } }] },
    { role: "tool" as const, content: [{ type: "tool-result" as const, toolCallId: "w", toolName: "close_nr_issue", output: { type: "text", value: "50 50" } }] },
  ];
  const card = { ...valid, explanation: [valid.explanation[0]] };
  assert.equal((await ask(card, [{ role: "user" as const, content: "why?" }, ...write])).recorded, false);
});

test("findingFromMessages reads a root cause without confidence as unverified", () => {
  const { confidence: _c, unknown: _u, ...bare } = valid;
  assert.deepEqual(findingFromMessages(msgs(call(bare))), { ...bare, confidence: "unverified" });
  assert.match(findingMarkdown(bare), /^\*\*Problem \(unverified\):\*\*/);
});

test("findingFromMessages keeps inline markdown and findingMarkdown passes it through", () => {
  const statement = "**50 of 50** connections held; `PoolTimeoutError` from 10:05.";
  const card = { ...valid, explanation: [{ statement, source: "Pool usage" }] };
  assert.equal(findingFromMessages(msgs(call(card)))?.explanation[0].statement, statement);
  assert.ok(findingMarkdown(card).includes(statement));
});

test("findingFromMessages skips invalid input and unfinished calls", () => {
  assert.deepEqual(findingFromMessages(msgs(call(valid), call({ title: "x" }), call({ ...valid, title: "z" }, "input-available"))), valid);
  const facts = Array.from({ length: 11 }, (_, i) => ({ statement: String(i), source: "q" }));
  assert.equal(findingFromMessages(msgs(call({ ...valid, explanation: facts.slice(0, 10) })))?.explanation.length, 10);
  assert.deepEqual(findingFromMessages(msgs(call({ ...valid, explanation: facts })))?.explanation, facts);
  assert.equal(findingFromMessages([]), null);
});

test("every session gets report_finding", () => {
  assert.ok("report_finding" in withSessionTools({}, {} as Db, "s"));
  assert.ok(WRITE_TOOLS.has("report_finding"));
});

test("provider actions cannot enter a session even through scoped extras", () => {
  const provider = { execute_nrql: diagnosticRead({}), ack_nr_issue: { id: "general" }, close_nr_issue: { id: "general" } };
  const tools = withSessionTools(provider, {} as Db, "s", { close_nr_issue: { id: "scoped" }, report_alert_summary: {} }, true);
  assert.deepEqual(Object.keys(tools).sort(), ["ask_user", "execute_nrql", "report_alert_summary", "report_finding", "set_timer"]);
});

test("findingMarkdown renders the sections and skips empty ones", () => {
  assert.equal(
    findingMarkdown({ ...valid, action: "Closed the issue" }),
    "**Problem (likely):** Pool exhausted by a retry storm\n\nThe pool ran out of connections.\n\n1. Pool usage hit 50 of 50 connections.\n2. Retries rose to 56.3 per second.\n\n**Action taken:** Closed the issue\n\n**Unknown:** Who sent the retries.\n\n**Sources:**\n- Pool usage\n- Retry rate",
  );
});

test("a summary parses, drops root-cause fields but keeps unknown, and renders as a summary", () => {
  const summary = { kind: "summary" as const, title: "", answer: "Checkout is healthy at 0.2% errors", explanation: [{ statement: "p95 is 210 ms", source: "Latency" }] };
  assert.deepEqual(findingFromMessages(msgs(call({ ...summary, confidence: "likely", verdict: "problem", unknown: "No release time" }))), { ...summary, unknown: "No release time" });
  assert.equal(findingMarkdown(summary), "Checkout is healthy at 0.2% errors\n\n1. p95 is 210 ms\n\n**Sources:**\n- Latency");
});

test("a card saved in the old headline shape still parses", () => {
  const old = { kind: "root_cause", headline: "Pool exhausted", chain: [{ fact: "a 1", query: "Pool usage" }], gap: "Deploy history", confidence: "likely" };
  assert.deepEqual(findingFromMessages(msgs(call(old))), {
    kind: "root_cause", title: "", answer: "Pool exhausted", explanation: [{ statement: "a 1", source: "Pool usage" }], unknown: "Deploy history", confidence: "likely",
  });
});

test("a card recorded with failing checks reads as unverified with a note", () => {
  const summary = { ...valid, kind: "summary" as const };
  const f = findingFromMessages([{ parts: [{ type: "tool-report_finding", toolCallId: "x", state: "output-available", input: valid, output: { recorded: true, unchecked: "x" } } as never] }]);
  assert.equal(f?.confidence, "unverified");
  assert.equal(findingFromMessages([{ parts: [{ type: "tool-report_finding", toolCallId: "x", state: "output-available", input: summary, output: { recorded: true, unchecked: "x" } } as never] }])?.unknown, `Who sent the retries. ${UNCHECKED_NOTE}`);
});

test("a query of the same step is a source", async () => {
  const step = reportFindingTool({ stepReads: () => [{ toolName: "execute_nrql", input: { title: "Retry rate" }, text: "perSecond\n56.33" }] }) as any;
  const first = [{ role: "user" as const, content: "why?" }, ...query("a", "Pool usage", "used,max\n50,50")];
  assert.deepEqual(await step.execute(valid, { messages: first, toolCallId: "t" }), { recorded: true });
});

test("an old card with no chain or points still parses", () => {
  assert.equal(findingFromMessages(msgs(call({ kind: "summary", headline: "Healthy", details: "", points: [] })))?.answer, "Healthy");
  assert.equal(findingFromMessages(msgs(call({ kind: "root_cause", headline: "Pool", confidence: "likely" })))?.answer, "Pool");
  assert.equal(findingMarkdown({ kind: "summary", title: "", answer: "Healthy", explanation: [] }), "Healthy");
});

test("an answer card with no evidence is recorded and read back without a label", async () => {
  const card = { kind: "answer" as const, title: "No deploy today", answer: "No. No deploy ran today.", explanation: [] };
  assert.deepEqual(findingFromMessages(msgs(call(card))), card);
  assert.match(findingMarkdown(card), /^No deploy today\n\nNo\. No deploy ran today\.$/);
  const out = await (reportFindingTool() as any).execute(card, { messages: [], toolCallId: "t" });
  assert.deepEqual(out, { recorded: true });
});

test("a summary retains the measured comparison in the API", () => {
  const input = { ...valid, kind: "summary", cause: { test: "Contrast" } };
  const summary = findingFromMessages(msgs({ ...call(input), output: { recorded: true, causeLine: "Measured comparison." } }));
  assert.match(findingMarkdown(summary!), /Measured association.*Measured comparison/);
});

test("asking for fixes cannot authorize advice", async () => {
  const user = { role: "user", content: "Please suggest a fix." };
  for (const extra of [{ answer: "You should restart the worker." }, { unknown: "Suggested fix: add a guard." }]) {
    const output = await ask({ ...valid, ...extra }, [user, ...turn().slice(1)]);
    assert.equal(output.recorded, false);
  }
});

test("duplicate successful titles need one matching ID and persist the exact reviewed citation", async () => {
  const messages = [...turn(), ...query("c", "Pool usage", "used,max\n1,2")];
  const report = reportFindingTool({ review: async () => null }) as any;
  const submit = (sourceCalls?: string[]) => report.execute({ ...valid, sourceCalls }, { messages, toolCallId: "f" });
  assert.match((await submit()).problems, /sourceCalls/);
  assert.equal((await submit(["a", "c"])).recorded, false);
  assert.deepEqual((await submit(["a"])).proof, [{ call: "a" }, { call: "b" }]);
});
