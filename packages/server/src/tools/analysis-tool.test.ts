import { test } from "node:test";
import assert from "node:assert/strict";
import { createBeginAnalysisTool } from "./analysis-tool.js";
import { REVIEW_FAILED } from "../agents/utility/review.js";

test("a second opinion reads the transcript without requiring a particular investigation format", async () => {
  const messages = [{ role: "user" as const, content: "Did the queue recover?" }];
  const conclusion = "Errors stopped.";
  const feedback = "Did work continue after the last error?";
  const tool = createBeginAnalysisTool(async (proposal, history) => {
    assert.equal(proposal, conclusion);
    assert.deepEqual(history, messages);
    return feedback;
  });
  assert.deepEqual(await tool.execute!({ conclusion }, { messages, toolCallId: "t", context: {} }), { feedback });
});

test("unavailable review never reports success", async () => {
  const tool = createBeginAnalysisTool(async () => REVIEW_FAILED);
  assert.deepEqual(await tool.execute!({ conclusion: "Healthy" }, { messages: [], toolCallId: "t", context: {} }), { error: REVIEW_FAILED });
});
