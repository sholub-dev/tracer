import { TooltipProvider } from "../ui/tooltip";
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { latestCard, matchSources, type CardData } from "../../lib/finding-card";
import { formatValue, percentileColumns } from "../../lib/result-utils";
import { ActivityGroup } from "./ActivityGroup";
import { FindingCard } from "./FindingCard";
import { displayQueryData, ProviderStep, ResultCard } from "./ToolParts";

const data = [
  { comparison: "previous", failures: 12, requests: 2200 },
  { comparison: "current", failures: 8, requests: 1300 },
];
const step = {
  type: "tool-execute_nrql", state: "output-available", toolCallId: "a", input: { title: "Requests" },
  output: { parts: [{ type: "query", query: "SELECT count(*) FROM Transaction", results: data }] },
};
test("live and saved replies show results with the query collapsed", () => {
  for (const running of [true, false]) {
    const html = renderToStaticMarkup(
      <TooltipProvider><ActivityGroup status={{ label: "Checking", effort: "1 tool call", running }}>
        <ProviderStep part={step} isAnimating={running} />
      </ActivityGroup></TooltipProvider>);
    assert.equal(html.match(/aria-expanded="true"/g)?.length, 2);
    assert.match(html, /<button[^>]*aria-expanded="false"[^>]*>New Relic<svg/);
    assert.doesNotMatch(html, /SELECT count/);
    assert.match(html, /<table/);
  }
});

test("pending queries and older raw results also hide the input by default", () => {
  for (const pending of [true, false]) {
    const part = {
      ...step,
      input: { query: "SELECT count(*) FROM Transaction" },
      state: pending ? "input-available" : "output-available",
      output: pending ? undefined : data,
    };
    const html = renderToStaticMarkup(
      <TooltipProvider><ProviderStep part={part} isAnimating={pending} /></TooltipProvider>,
    );
    assert.match(html, /aria-label="New Relic query"/);
    assert.doesNotMatch(html, /SELECT count/);
    assert.equal(html.includes("<table"), !pending);
  }
});

test("the provider opens the query beside the title on cited results", () => {
  for (const inline of [true, false]) {
    const html = renderToStaticMarkup(<ResultCard part={{ ...step, type: "tool-execute_hogql" }} inline={inline} />);
    assert.match(html, /Requests<\/p>.*aria-expanded="false"[^>]*>PostHog<svg/);
    assert.doesNotMatch(html, /View query|Hide query|SELECT count/);
    assert.match(html, /<table/);
  }
});

test("partial results show the evidence boundary without the rejected verdict", () => {
  const card = latestCard([step, {
    type: "tool-report_finding", state: "output-available",
    input: { kind: "summary", title: "Rejected", answer: "Everything is stable", explanation: [] },
    output: { recorded: true, withheld: true, proof: [], observations: [], reviewedObservations: [], baselineMissing: true },
  }], false)!;
  const html = renderToStaticMarkup(<FindingCard card={card} />);
  assert.match(html, /normal range/);
  assert.doesNotMatch(html, /Partial answer|Exact values|Retrieved/);
  assert.doesNotMatch(html, /Rejected|stable|<details/);
});

test("only an unambiguous cited read supplies a chart after a refresh", () => {
  const other = { ...step, toolCallId: "b" };
  assert.equal(matchSources(["Requests"], [step, other], new Set(["a"]))[0], step);
  assert.equal(matchSources(["Requests"], [step, other], new Set(["a", "b"]))[0], undefined);
  assert.equal(matchSources(["Requests"], [step, other], new Set())[0], undefined);
});

test("verified prose does not repeat the source as an extra panel or badge", () => {
  const card: CardData = {
    title: "Queue", kind: "root_cause", confidence: "likely", verdict: "problem", answer: "Delayed",
    explanation: [{ statement: "Measured", source: "Requests" }], action: "", unknown: "Origin is unknown.",
  };
  const html = renderToStaticMarkup(<FindingCard card={card} />);
  assert.doesNotMatch(html, /<figure|<table|<svg|Partial answer|>Answer<|>Summary<|>Problem</);
  assert.match(html, /Measured/);
  assert.match(html, /Origin is unknown/);
  assert.doesNotMatch(html, /<details/);
});

test("the open query timeline distinguishes small rates and masks private fields without editing the result", () => {
  const raw = [{ owner: "example@example.test", token: "sensitive", count: 32 }];
  assert.deepEqual(displayQueryData(raw), [{ owner: "[email]", token: "[redacted]", count: 32 }]);
  assert.equal(raw[0].token, "sensitive");
  assert.equal(formatValue(0.00772412), "0.007724");
  assert.equal(formatValue(0.00892218), "0.008922");
});

test("nested ranks retain nulls and precision and cannot overwrite another measurement", () => {
  const raw = [{ "percentile.duration": { "95": 0.1, "99.9": null } }];
  assert.deepEqual(percentileColumns(raw), [{ "P95 duration": 0.1, "P99.9 duration": null }]);
  assert.equal(raw[0]["percentile.duration"][95], 0.1);
  const conflicting = [{ ...raw[0], "P95 duration": 7 }];
  assert.equal(percentileColumns(conflicting), conflicting);
});

test("historical tool results identify a mislabeled transaction count and converted duration percentiles", () => {
  const query = "SELECT count(*) AS 'Errors', percentage(count(*), WHERE error IS true) AS 'Error rate' FROM Transaction WHERE appName = 'shop' FACET request.uri";
  const part = { ...step, output: { parts: [{ type: "query", query, results: [{ facet: "/orders", Errors: 450, "Error rate": 0 }] }] } };
  const html = renderToStaticMarkup(<TooltipProvider><ProviderStep part={part} isAnimating={false} /></TooltipProvider>);
  assert.match(html, /Transactions \(aliased as Errors\)/);
  assert.deepEqual(percentileColumns([{ "percentile.duration * 1000": { "95": 106 } }]), [{ "P95 duration (ms)": 106 }]);
});
