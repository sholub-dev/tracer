import { test } from "node:test";
import assert from "node:assert/strict";
import type { UIMessage } from "ai";
import { alertFindingFromMessages, latestRunSummary, dismissalFromMessages, dismissAlertTool, reportAlertSummaryTool, summaryFromMessages } from "./alert-summary.js";

const valid = {
  severity: "low", policy: "p", started: "s", status: "stopped",
  issues: [],
};
const call = (input: unknown) => ({ type: "tool-report_alert_summary", toolCallId: "x", state: "output-available", input, output: {} });

test("summaryFromMessages skips a later call with invalid input and returns the earlier valid one", () => {
  const messages = [{ id: "", role: "assistant", parts: [call(valid), call({ severity: "nope" })] }] as unknown as UIMessage[];
  assert.deepEqual(summaryFromMessages(messages), valid);
});

test("summaryFromMessages returns null when no call is valid", () => {
  const messages = [{ id: "", role: "assistant", parts: [call({ severity: "nope" })] }] as unknown as UIMessage[];
  assert.equal(summaryFromMessages(messages), null);
});

test("dismissalFromMessages returns the reason of a successful call and null without one", () => {
  const part = (state: string) => ({ type: "tool-dismiss_alert", toolCallId: "d", state, input: { reason: "incident 1 closed" } });
  const of = (...parts: unknown[]) => [{ id: "", role: "assistant", parts }] as unknown as UIMessage[];
  assert.equal(dismissalFromMessages(of(part("output-available"))), "incident 1 closed");
  assert.equal(dismissalFromMessages(of(part("output-error"))), null);
  assert.equal(dismissalFromMessages(of(call(valid))), null);
  assert.equal(dismissalFromMessages(of(part("output-available"), call(valid))), null);
  assert.equal(dismissalFromMessages(of(call(valid), part("output-available"))), "incident 1 closed");
});

test("a dismissal of an earlier run does not apply to a later run", () => {
  const dismiss = { type: "tool-dismiss_alert", toolCallId: "d", state: "output-available", input: { reason: "incident 1 closed" } };
  const user = (t: string) => ({ id: "", role: "user", parts: [{ type: "text", text: t }] });
  const assistant = (...parts: unknown[]) => ({ id: "", role: "assistant", parts });
  const first = [user("Monitor triggered"), assistant(dismiss)];
  assert.equal(dismissalFromMessages(first as unknown as UIMessage[]), "incident 1 closed");
  const later = [...first, user("Follow-up timer (set 10:00, due 10:05, now 10:06): scheduled re-check"), assistant({ type: "text", text: "Errors are back." })];
  assert.equal(dismissalFromMessages(later as unknown as UIMessage[]), null);
});

test("alertFindingFromMessages keeps the finding of the alert run, not of a later follow-up", () => {
  const finding = (headline: string) => ({ type: "tool-report_finding", toolCallId: "f", state: "output-available", input: { kind: "summary", title: "", answer: headline, explanation: [{ statement: "x", source: "q" }] } });
  const msg = (...parts: unknown[]) => ({ id: "", role: "assistant", parts });
  const run = [msg(finding("Pool exhausted."), call(valid))];
  const followUp = [...run, { id: "", role: "user", parts: [] }, msg(finding("Errors stopped."))] as unknown as UIMessage[];
  assert.equal(alertFindingFromMessages(followUp)?.answer, "Pool exhausted.");
  assert.equal(alertFindingFromMessages([msg(finding("Only card."))] as unknown as UIMessage[])?.answer, "Only card.");
});

test("latestRunSummary reads the run a steered message trails", () => {
  const user = { id: "u", role: "user", parts: [{ type: "text", text: "alert" }] } as unknown as UIMessage;
  const steered = { id: "s", role: "user", metadata: { steered: true }, parts: [{ type: "text", text: "also check x" }] } as unknown as UIMessage;
  const reply = { id: "", role: "assistant", parts: [call(valid)] } as unknown as UIMessage;
  assert.deepEqual(latestRunSummary([user, reply, steered]), latestRunSummary([user, reply]));
  assert.ok(latestRunSummary([user, reply, steered]));
});

const slackInput = { ...valid, state: "ongoing", notify: false, issues: [{ service: "svc", endpoint: "/a", errors: "318 × Auth0Exception", userImpact: "none" }] };
const sentBackResult = (problems: string) => ({
  role: "tool" as const,
  content: [{ type: "tool-result" as const, toolCallId: "p", toolName: "report_alert_summary", output: { type: "json" as const, value: { recorded: false, problems, next: "n" } } }],
});
const runSummary = (slack: boolean, problems: string | null | undefined) => {
  const seen: number[] = [];
  const t = reportAlertSummaryTool({ slack }, problems === undefined ? undefined : async () => { seen.push(1); return problems; }) as any;
  return { seen, call: (messages: unknown[] = []) => t.execute(slackInput, { messages, toolCallId: "t" }) };
};

test("the alert summary is sent back once, then withheld if still unsupported", async () => {
  const { call } = runSummary(true, "- issues: 318 is the endpoint total.");
  const first = await call();
  assert.equal(first.recorded, false);
  assert.match(first.problems, /endpoint total/);
  assert.match(first.next, /call report_alert_summary again/);
  assert.deepEqual(await call([sentBackResult(first.problems)]), { recorded: true, withheld: true });
});

test("an OK or null (no problems) review records the summary", async () => {
  assert.deepEqual(await runSummary(true, "OK").call(), { recorded: true });
  assert.deepEqual(await runSummary(true, null).call(), { recorded: true });
});

test("the alert summary reviews state even without Slack when a callback is available", async () => {
  const noSlack = runSummary(false, "- x");
  assert.equal((await noSlack.call()).recorded, false);
  assert.equal(noSlack.seen.length, 1);
  assert.deepEqual(await runSummary(true, undefined).call(), { recorded: true });
});

test("a summary the review sent back is never read as the report", () => {
  const rejected = { ...call({ ...valid, policy: "rejected" }), output: { recorded: false, problems: "x", next: "y" } };
  const messages = [{ id: "", role: "assistant", parts: [call(valid), rejected] }] as unknown as UIMessage[];
  assert.deepEqual(summaryFromMessages(messages), valid);
  assert.equal(summaryFromMessages([{ id: "", role: "assistant", parts: [rejected] }] as unknown as UIMessage[]), null);
  assert.equal(alertFindingFromMessages([{ id: "", role: "assistant", parts: [rejected] }] as unknown as UIMessage[]), null);
});

test("a summary the review finds a problem in is sent back, and the last step withholds it", async () => {
  const t = (final: boolean) => reportAlertSummaryTool({ slack: true }, async () => "issues: the value is below its normal level.", () => 0, () => final) as any;
  const sentBack = await t(false).execute(valid, { messages: [], toolCallId: "s" });
  assert.equal(sentBack.recorded, false);
  assert.equal(sentBack.problems, "issues: the value is below its normal level.");
  assert.deepEqual(await t(true).execute(valid, { messages: [], toolCallId: "s" }), { recorded: true, withheld: true });
});

test("a withheld summary cannot publish details or revive an earlier resolved state", () => {
  const withheld = { ...call({ ...valid, state: "resolved" }), output: { recorded: true, withheld: true } };
  const messages = [{ id: "", role: "assistant", parts: [call(valid), withheld] }] as unknown as UIMessage[];
  assert.equal(summaryFromMessages(messages), null);
  assert.equal(latestRunSummary(messages), null);
});

test("dismissal requires positive review and cannot relay a remedy", async () => {
  const input = { reason: "Every incident closed at 13:58" };
  const options = { toolCallId: "d", messages: [], context: {} };
  const accepted = await dismissAlertTool(async () => true).execute!(input, options);
  assert.deepEqual(accepted, { recorded: true });
  for (const tool of [dismissAlertTool(), dismissAlertTool(async () => false)]) {
    const output = await tool.execute!(input, options);
    const messages = [
      { role: "assistant", parts: [{ type: "tool-dismiss_alert", state: "output-available", input, output }] },
    ] as unknown as UIMessage[];
    assert.equal(dismissalFromMessages(messages), null);
  }
  const advice = { reason: "The log is recommending to restart the gateway." };
  const result = await dismissAlertTool(async () => true).execute!(advice, options);
  assert.equal((result as { recorded: boolean }).recorded, false);
});
