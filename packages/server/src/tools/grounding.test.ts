import { test } from "node:test";
import assert from "node:assert/strict";
import { queryTitles } from "./grounding.js";
import { toolModelOutput } from "./provider-tool-helpers.js";

test("a failed query is not a source: in the messages, as a masked original and as a read of the same step", () => {
  const failed = toolModelOutput({ error: "bad query" });
  const ok = toolModelOutput({ analysis: "a,1" });
  const call = (id: string, title: string) => ({ type: "tool-call" as const, toolCallId: id, toolName: "execute_nrql", input: { title } });
  const result = (id: string, output: unknown) => ({ type: "tool-result" as const, toolCallId: id, toolName: "execute_nrql", output });
  const messages = [
    { role: "assistant", content: [call("1", "Failed"), call("2", "Masked"), call("3", "Good")] },
    { role: "tool", content: [result("1", failed), result("2", { type: "text", value: "stub" }), result("3", ok)] },
  ] as never;
  const reads = [{ toolName: "execute_nrql", input: { title: "Same step" }, text: failed.value }];
  assert.deepEqual([...queryTitles(messages, new Map([["2", failed.value]]), reads).keys()], ["good"]);
});
