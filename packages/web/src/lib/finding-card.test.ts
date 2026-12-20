import { test } from "node:test";
import assert from "node:assert/strict";
import { chartSources, latestCard, matchSources, partialFinding } from "./finding-card";

test("a partial streaming card shows the fields it has", () => {
  assert.equal(partialFinding({}), null);
  assert.equal(partialFinding({ kind: "root_cause" }), null);
  const c = partialFinding({ kind: "root_cause", verdict: "problem", title: "Pool full", explanation: [{ statement: "Errors rose", source: "Error ra" }, { statement: "Pool at 100", source: "Pool" }] }, true);
  assert.equal(c?.title, "Pool full");
  assert.equal(c?.confidence, undefined);
  assert.deepEqual(c?.explanation.map((e) => e.source), ["Error ra", ""]);
});

test("a finished card keeps every source and defaults confidence", () => {
  const c = partialFinding({ kind: "root_cause", title: "t", answer: "a", explanation: [{ statement: "s", source: "Q1" }], unknown: "u" }, true);
  assert.equal(c?.explanation[0].source, "Q1");
  assert.equal(partialFinding({ kind: "root_cause", title: "t", answer: "a", explanation: [{ statement: "s", source: "Q1" }] })?.confidence, "unverified");
});

test("an old card keeps its headline as the answer", () => {
  const c = partialFinding({ kind: "summary", headline: "All fine", details: "- one\n- two", points: [] });
  assert.equal(c?.title, "");
  assert.equal(c?.answer, "All fine");
  assert.equal(c?.explanation.length, 2);
});

test("a card shows only after a check accepted it, and a sent-back card never shows while the run goes", () => {
  const input = { kind: "summary", title: "t", answer: "a", explanation: [{ statement: "s", source: "Q" }] };
  const rejected = { type: "tool-report_finding", state: "output-available", input, output: { recorded: false } };
  const next = { type: "tool-report_finding", state: "input-streaming", input: { ...input, title: "better" } };
  assert.equal(latestCard([next], true), null, "a card being written does not show");
  assert.equal(latestCard([rejected, next], true), null, "a sent-back card does not show");
  const recorded = { ...rejected, input: { ...input, title: "first" }, output: { recorded: true } };
  assert.equal(latestCard([rejected, recorded], true)?.title, "first");
  assert.equal(latestCard([recorded, rejected], false)?.title, "first", "after the run, the recorded card wins");
  assert.equal(latestCard([rejected], false)?.title, "Investigation incomplete", "rejected draft stays hidden");
});

test("sources match parts by title ignoring case", () => {
  const parts = [{ id: 1, input: { title: "Error rate" } }, { id: 2, input: { title: "Pool use" } }, { id: 3, input: {} }];
  assert.deepEqual(matchSources(["pool USE", "Missing"], parts).map((p) => p?.id), [2, undefined]);
});

test("a source matches its successful query before a later failed one", () => {
  const ok = { id: 1, input: { title: "Errors" }, state: "output-available", output: { rows: [] } };
  const failed = { id: 2, input: { title: "Errors" }, state: "output-error" };
  assert.equal(matchSources(["Errors"], [ok, failed])[0]?.id, 1);
  assert.equal(matchSources(["Errors"], [failed])[0]?.id, 2);
});

test("the standard card draws cited series first and breakdowns next, never a single row or a comparison", () => {
  const rows: Record<string, Record<string, unknown>[]> = {
    Totals: [{ count: 5 }],
    Compare: [{ comparison: "current", facet: "a", count: 1 }, { comparison: "previous", facet: "a", count: 2 }],
    Breakdown: [{ facet: "a", count: 3 }, { facet: "b", count: 2 }],
    Trend: [{ beginTimeSeconds: 1, count: 1 }, { beginTimeSeconds: 2, count: 2 }],
  };
  const card = { explanation: ["Totals", "Compare", "Breakdown", "Trend", "Trend"].map((source) => ({ statement: "s", source })) };
  assert.deepEqual(chartSources(card, (s) => rows[s]), ["Trend", "Breakdown"]);
});

test("an action or unknown that says none is dropped", () => {
  const card = partialFinding({ kind: "summary", title: "t", answer: "a", explanation: [], action: "None", unknown: "None. All signals match." }, false);
  assert.equal(card?.action, "");
  assert.equal(card?.unknown, "");
  assert.equal(partialFinding({ kind: "summary", title: "t", answer: "a", explanation: [], unknown: "None of the 12 hosts report it." }, false)?.unknown, "None of the 12 hosts report it.");
});

test("a scalar finding never shows an uncited chart", () => {
  const rows: Record<string, Record<string, unknown>[]> = { Totals: [{ count: 5 }], Trend: [{ beginTimeSeconds: 1 }, { beginTimeSeconds: 2 }] };
  const card = { explanation: [{ statement: "s", source: "Totals" }] };
  assert.deepEqual(chartSources(card, (s) => rows[s]), []);
});

test("the cause line comes from the check, and a refuted suspicion is dropped", () => {
  const input = { kind: "root_cause", title: "t", answer: "a", explanation: [], cause: { test: "T", maybe: { statement: "May be retries.", check: "Compare with last week." } } };
  const part = (output: unknown) => ({ type: "tool-report_finding", state: "output-available", input, output });
  assert.deepEqual(latestCard([part({ recorded: true, causeLine: "X is on 90% of failing." })], false)?.cause, { line: "X is on 90% of failing.", maybe: { statement: "May be retries.", check: "Compare with last week." } });
  assert.equal(latestCard([part({ recorded: true, maybeDropped: true })], false)?.cause, undefined);
});

test("a withheld finding exposes only the observations that survived review", () => {
  const input = { kind: "summary", title: "All good", answer: "Try a rollback.", explanation: [{ statement: "8 errors", source: "logs" }, { statement: "invented", source: "logs" }], fix: { proposal: "restart" } };
  const card = latestCard([{ type: "tool-report_finding", state: "output-available", input, output: { recorded: true, withheld: true, observations: [0] } }], false);
  assert.equal(card?.title, "Investigation incomplete");
  assert.deepEqual(card?.explanation, [input.explanation[0]]);
  assert.doesNotMatch(JSON.stringify(card), /rollback|restart|invented/);
});

test("the evidence disclosure follows the surviving fact and excludes unrelated charts", () => {
  const input = { kind: "summary", title: "t", answer: "a", explanation: [{ statement: "wrong", source: "Old" }, { statement: "right", source: "New" }] };
  const proof = [{ claim: "e0", tool: "old", column: "errors", value: 100, row: 2 }, { claim: "e1", tool: "events", column: "failures", value: 0, row: 0 }];
  const output = { recorded: true, withheld: true, observations: [1], proof };
  const card = latestCard([{ type: "tool-report_finding", state: "output-available", input, output }], false)!;
  assert.deepEqual(card.explanation, [input.explanation[1]]);
  assert.doesNotMatch(JSON.stringify(card), /wrong|100/);
  assert.deepEqual(chartSources(card, () => [{ n: 1 }, { n: 2 }]), []);
});

test("the reader never sees the intermediate draft", () => {
  const draft = { type: "tool-report_finding", state: "output-available", input: { title: "Draft", answer: "Private" }, output: { recorded: false, followUp: { question: "Which cohort?" } } };
  assert.equal(latestCard([draft], true), null);
  const accepted = { ...draft, input: { title: "Measured", answer: "Checkout recorded 17 errors." }, output: { recorded: true, proof: [{ claim: "answer", row: 1, column: "errors", tool: "read_events", value: 17 }] } };
  const card = latestCard([draft, accepted], false);
  assert.equal(card?.title, "Measured");
});

test("the checked card locates the precise read after a refresh", () => {
  const parts = [
    { type: "tool-read", toolCallId: "old", input: { title: "Pending trace" }, state: "output-available" },
    { type: "tool-read", toolCallId: "fresh", input: { title: "Refreshed trace" }, state: "output-available" },
    {      type: "tool-report_finding", state: "output-available", input: { title: "Checkout", answer: "Latency increased", unknown: "No baseline" },
      output: {        recorded: true, coverage: [{ id: "f0", state: "blocked" }], proof: [
        { claim: "answer", call: "fresh", table: 1, row: 0, column: "duration", value: 120, unit: "ms", tool: "read" },
      ]      }    },
  ];
  const card = latestCard(parts, false);
  assert.deepEqual(card?.citedCalls, new Set(["fresh"]));
});

test("automatic charts omit raw recommendations even inside nested attributes", () => {
  const card = { explanation: [{ statement: "The checkout failed.", source: "Trace" }] };
  const data = [{ event: "failure", metadata: { payload: "You should restart the gateway" } }, { event: "success" }];
  assert.deepEqual(chartSources(card, () => data), []);
});

test("only checked fields survive without free text from the review", () => {
  const input = { kind: "summary", title: "Draft", answer: "Not shown", explanation: [] };
  const published = { ...input, title: "Queue", answer: "Impact is unknown.", explanation: [{ statement: "A sample was returned.", source: "Workers" }] };
  const proof = ["answer", "e0"].map(claim => ({ claim, tool: "read", column: "failures", row: 1 }));
  const graph = {    facts: [
    { id: "answer", level: "association", state: "observed" },
    { id: "e0", level: "observation", state: "limited", gaps: ["sampled", "Restart now."] },
  ]  };
  const output = { recorded: true, published, proof, graph };
  const card = latestCard([{ type: "tool-report_finding", state: "output-available", input, output }], false)!;
  assert.equal(card.title, "Queue");
  assert.doesNotMatch(JSON.stringify(card), /Restart|Draft/);
});

test("the selected timeline leads even if a different series is cited first", () => {
  const card = { trend: "Peak", explanation: [{ statement: "Other data", source: "Control" }] };
  const rows = (s: string) => [1, 2].map(i => ({ beginTimeSeconds: (s === "Control" ? 50 : 1) + i, errors: i }));
  assert.deepEqual(chartSources(card, rows), ["Peak", "Control"]);
});

test("an interrupted review keeps verified facts only after the turn stops", () => {
  const report = {    type: "tool-report_finding", state: "output-available", input: { title: "Hidden", answer: "Draft" }, output: {
    recorded: false, withheld: true, observations: [0], reviewedObservations: [{ statement: "8 errors", source: "Orders" }], proof: [],
  }  };
  assert.equal(latestCard([report], true), null);
  const card = latestCard([report], false)!;
  assert.equal(card.incomplete, true);
  assert.equal(card.explanation[0].statement, "8 errors");
  assert.equal(card.action, "");
  assert.doesNotMatch(JSON.stringify(card), /Hidden|Draft/);
});
