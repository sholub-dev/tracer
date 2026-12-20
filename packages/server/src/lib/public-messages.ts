import { containsAdvice, protectedText, findingFromMessages } from "@tracer-sh/shared";
import type { UIMessage } from "ai";
type Event = Record<string, unknown>;
const internal = new Set(["begin_analysis", "report_finding", "report_alert_summary", "dismiss_alert", "report_issue_status"]);
const placeholder = {
  kind: "summary",
  title: "Investigation incomplete",
  answer: "I could not verify the conclusion.",
  explanation: [],
};

// Model history and the private review log retain the original call. Never use
// them as a client transcript. This projection also applies after reconnection.
function reviewed(name: string, input: unknown, output: unknown): { input: unknown; output: Event } {
  const o = output as Event | undefined;
  const rejected = { input: name === "report_finding" ? placeholder : {}, output: { recorded: false } };
  if (name === "begin_analysis") return { input: {}, output: {} };
  if (output === "Recorded" && name === "report_finding") return reviewed(name, input, { recorded: true });
  if (name === "report_issue_status")
    return {
      input: {},
      output: typeof o?.recorded === "number" ? { recorded: o.recorded } : { error: "Issue report unavailable." },
    };
  if (o?.recorded !== true) return rejected;
  if (name !== "report_finding")
    return { input: {}, output: o.withheld ? { recorded: true, withheld: true } : { recorded: true } };
  if (o.unchecked && !o.withheld) return rejected;
  const card = findingFromMessages([{ parts: [{ type: "tool-report_finding", state: "output-available", input, output }] }]);
  if (!card || containsAdvice(card) || protectedText(JSON.stringify(card))) return rejected;
  // Withheld legacy answers may include separately reviewed observations.
  // Project only their public text. Never return draft claims or reviewer notes.
  if (o.withheld) return {
    input: card,
    output: {
      recorded: true, withheld: true,
      observations: card.explanation.map((_, i) => i),
      reviewedObservations: card.explanation,
      ...(o.reviewedGap === card.unknown && { reviewedGap: card.unknown }),
    },
  };
  return {
    input: card,
    output: {
      recorded: true,
      proof: o.proof,
      ...(o.audited === true && { audited: true }),
      causeLine: card.cause?.line,
      alertLine: card.cause?.alertLine,
      notShown: card.cause?.notShown,
    },
  };
}

// Provider signatures belong to private model replay. They can be large, including on ordinary reads.
function publicPart<T extends Event>(part: T): T {
  if (!("providerMetadata" in part || "callProviderMetadata" in part || "resultProviderMetadata" in part)) return part;
  const { providerMetadata: _, callProviderMetadata: _call, resultProviderMetadata: _result, ...visible } = part;
  return visible as T;
}

export function clientMessages(messages: UIMessage[], { forModel = false } = {}): UIMessage[] {
  return messages.map((m) =>
    m.role !== "assistant"
      ? m
      : {
          ...m,
          parts: m.parts
            .filter((p) => p.type !== "reasoning")
            .map((part) => {
              const p = part as Event;
              const name = part.type === "dynamic-tool" ? String(p.toolName) : part.type.slice(5);
              if (!internal.has(name)) return forModel ? part : publicPart(part);
              const result = reviewed(name, p.input, p.state === "output-available" ? p.output : undefined);
              return {
                type: part.type,
                toolCallId: p.toolCallId,
                // Gemini requires its original tool signature on follow-ups. Keep it out of the public card.
                ...(forModel && p.callProviderMetadata ? { callProviderMetadata: p.callProviderMetadata } : {}),
                ...(part.type === "dynamic-tool" && { toolName: name }),
                state: "output-available",
                ...result,
              } as UIMessage["parts"][number];
            }),
        },
  );
}

export function clientStream() {
  const pending = new Map<string, { name: string; input?: unknown }>();
  return (event: Event): Event[] => {
    const { type, toolCallId: id, toolName } = event;
    if (typeof type !== "string" || type.startsWith("reasoning-")) return [];
    if (typeof id !== "string") return [publicPart(event)];
    if (typeof toolName === "string" && internal.has(toolName) && type.startsWith("tool-input-"))
      pending.set(id, { name: toolName, input: event.input });
    const draft = pending.get(id);
    if (!draft) return [publicPart(event)];
    if (type === "tool-input-start") return [{ type, toolCallId: id, toolName: draft.name }];
    if (
      !["tool-input-error", "tool-output-error", "tool-output-available", "tool-output-denied"].includes(type) ||
      event.preliminary
    )
      return [];
    pending.delete(id);
    const { input, output } = reviewed(draft.name, draft.input, type === "tool-output-available" ? event.output : undefined);
    return [
      { type: "tool-input-available", toolName: draft.name, toolCallId: id, input },
      { type: "tool-output-available", toolCallId: id, output },
    ];
  };
}
