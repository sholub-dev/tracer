import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedIssueReport } from "./issue-review.js";
import { buildTranscript } from "../agents/utility/review.js";
import { protectedText } from "@tracer-sh/shared";
import type { ToolSet } from "ai";
test("only an approved issue report may reach storage or notifications", async () => {
  let writes = 0;
  const t = {
    execute: async () => {
      writes++;
      return { recorded: 1 };
    },
  } as unknown as ToolSet[string];
  const input = { severity: "high", issues: [{ issueId: "a", status: "ongoing", reason: "5 failed requests" }] };
  const controller = new AbortController();
  const options = { messages: [], context: undefined, toolCallId: "call", abortSignal: controller.signal };
  for (const review of [
    async () => "Unsupported",
    async () => "",
    async () => {
      throw Error("unavailable");
    },
  ])
    await checkedIssueReport(t, review).execute!(input, options);
  const run = checkedIssueReport(t, async () => null);
  for (const reason of ["You should restart the worker.", "User test@example.test failed.", "password=secret_12334"])
    await run.execute!({ ...input, issues: [{ ...input.issues[0], reason }] }, options);
  await checkedIssueReport(t, async () => {
    controller.abort();
    return null;
  }).execute!(input, options);
  assert.equal(writes, 0);
  await run.execute!(input, { ...options, abortSignal: undefined });
  assert.equal(writes, 1);
});
test("a prior proposed report never becomes evidence for another alert decision", () => {
  const transcript = buildTranscript(
    [
      { role: "user", content: "What happened?" },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolName: "report_issue_status", toolCallId: "x", input: { reason: "Private draft" } },
          { type: "tool-call", toolName: "dismiss_alert", toolCallId: "y", input: { reason: "Ignored dismissal" } },
        ],
      },
    ],
    0,
  );
  assert.doesNotMatch(transcript, /Private draft|Ignored dismissal/);
});
test("publication checks detect contact details and secret patterns without suppressing request IDs", () => {
  for (const v of [
    "test@example.test",
    "Authorization: Basic aGVsbG8xMjM0",
    "Bearer Abc0defaaaaaaaaaaaaaaaa",
    "token=alpha_12345",
  ])
    assert.ok(protectedText(v));
  for (const v of ["token=missing", "payment-9527", "ValidationError at decodeFrame", "requestId: ember"])
    assert.ok(!protectedText(v));
});
