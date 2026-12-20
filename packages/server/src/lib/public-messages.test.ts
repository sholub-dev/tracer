import assert from "node:assert/strict";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { findingFromMessages } from "@tracer-sh/shared";
import { clientMessages, clientStream } from "./public-messages.js";
const input = {
  kind: "summary",
  title: "Draft",
  answer: "You should restart the service.",
  explanation: [
    { statement: "Private hypothesis", source: "Draft" },
    { statement: "5 errors", source: "Request counts" },
  ],
};
const published = { kind: "summary", title: "Checkout errors", answer: "5 errors", explanation: [] };

const id = "id";
function events(output: unknown, name = "report_finding") {
  const project = clientStream();
  const data = { toolCallId: id, toolName: name };
  const before = [
    { type: "reasoning-delta", delta: "Draft" },
    { type: "tool-input-start", ...data },
    { type: "tool-input-delta", toolCallId: id, inputTextDelta: JSON.stringify(input) },
    { type: "tool-input-available", ...data, input },
    { type: "tool-output-available", toolCallId: id, output: input, preliminary: true },
  ].flatMap(project);
  assert.deepEqual(before, [{ type: "tool-input-start", ...data }]);
  return project({ type: "tool-output-available", toolCallId: id, output });
}
function restored(output: unknown) {
  const parts = [
    { type: "reasoning", text: "Draft" },
    { type: "tool-report_finding", toolCallId: id, state: "output-available", input, output },
  ];
  const messages = [{ id, role: "assistant", parts }] as UIMessage[];
  const projected = clientMessages(messages);
  assert.equal(messages[0].parts.length, 2);
  return projected;
}
test("live and restored answers expose the reviewed result only", () => {
  for (const output of [
    undefined,
    { error: "Aborted" },
    { recorded: false, problems: "Private" },
    { recorded: true, unchecked: "Private" },
    {
      recorded: true,
      withheld: true,
      unchecked: "Private",
      observations: [1],
      reviewedObservations: [input.explanation[1]],
      proof: [
        { claim: "e0", column: "Private" },
        { claim: "e1", column: "errors" },
      ],
    },
    { recorded: true, published },
  ]) {
    const transcript = events(output);
    const restoredParts = restored(output);
    assert.doesNotMatch(JSON.stringify([transcript, restoredParts]), /Draft|restart|Private/);
    assert.deepEqual(
      JSON.parse(JSON.stringify(transcript[0].input)),
      JSON.parse(JSON.stringify((restoredParts[0].parts[0] as { input: unknown }).input)),
    );
    const visible = findingFromMessages(restoredParts);
    if (output?.published) assert.deepEqual(visible, published);
    else if (output?.withheld) {
      assert.deepEqual(visible?.explanation, [input.explanation[1]]);
      assert.doesNotMatch(JSON.stringify(transcript[1]), /proof/);
    } else assert.equal(visible, null);
  }
});
test("no unreviewed alert, ledger or failed call text is sent to the client", () => {
  for (const name of ["report_alert_summary", "begin_analysis", "dismiss_alert"])
    assert.doesNotMatch(JSON.stringify(events({ recorded: true }, name)), /Draft|restart/);
  const project = clientStream();
  const event = { type: "tool-input-available", toolName: "read_snapshot", toolCallId: "read", input: { index: 42 } };
  assert.deepEqual(project(event), [event]);
  assert.doesNotMatch(
    JSON.stringify(project({ type: "tool-input-error", toolName: "report_finding", toolCallId: id, input, errorText: "Draft" })),
    /Draft|restart/,
  );
});
import { diagnosticText } from "./diagnosis.js";
test("unverified text after a tool read cannot reach storage, even in a follow-up", async () => {
  for (const resumed of [true, false]) {
    const stream = diagnosticText(async () => true, true, resumed);
    const output: unknown[] = [];
    const drain = stream.readable.pipeTo(
      new WritableStream({
        write(part) {
          output.push(part);
        },
      }),
    );
    const writer = stream.writable.getWriter();
    if (!resumed) await writer.write({ type: "tool-call", toolName: "read_events", toolCallId: "r", input: {} });
    await writer.write({ type: "text-start", id: "t" });
    await writer.write({ type: "text-delta", id: "t", text: "Everything looks healthy." });
    await writer.write({ type: "text-end", id: "t" });
    await writer.close();
    await drain;
    assert.doesNotMatch(JSON.stringify(output), /healthy|text-/);
  }
});

test("saved and streamed answers retain only recognized fields from the reviewed snapshot", () => {
  const output = { recorded: true, published: { ...published, obsolete: { text: "Private" } } };
  for (const response of [events(output), restored(output)]) {
    assert.doesNotMatch(JSON.stringify(response), /Private|obsolete|restart/);
    assert.match(JSON.stringify(response), /5 errors/);
  }
});

test("only private replay retains a reviewed tool's provider signature", () => {
  const messages = [{ id, role: "assistant", parts: [{
    type: "tool-report_finding", toolCallId: id, state: "output-available", input: published,
    output: { recorded: true }, callProviderMetadata: { google: { thoughtSignature: "opaque" } },
  }] }] as UIMessage[];
  assert.doesNotMatch(JSON.stringify(clientMessages(messages)), /opaque/);
  assert.match(JSON.stringify(clientMessages(messages, { forModel: true })), /opaque/);
});

test("read signatures stay in model replay and out of public events and history", () => {
  const signature = { google: { thoughtSignature: "opaque" } };
  const event = { type: "tool-input-available", toolName: "read_snapshot", toolCallId: id, input: {}, providerMetadata: signature };
  const messages = [{ id, role: "assistant", parts: [{
    type: "tool-read_snapshot", toolCallId: id, state: "output-available", input: {}, output: { count: 42 },
    callProviderMetadata: signature, resultProviderMetadata: signature,
  }] }] as UIMessage[];
  assert.doesNotMatch(JSON.stringify(clientStream()(event)), /opaque/);
  assert.doesNotMatch(JSON.stringify(clientMessages(messages)), /opaque/);
  assert.match(JSON.stringify(clientMessages(messages)), /42/);
  assert.match(JSON.stringify(clientMessages(messages, { forModel: true })), /opaque/);
});
