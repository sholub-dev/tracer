import type { ModelMessage } from "ai";
import { resultText, type StepResult } from "../agents/utility/review.js";
import { WRITE_TOOLS } from "./tool-gate.js";
import { isErrorText } from "./provider-tool-helpers.js";

// Every tool call is a query unless it writes state or only reads another session or a cut result.
export const NON_QUERY_TOOLS: ReadonlySet<string> = new Set([...WRITE_TOOLS, "read_past_session", "read_result", "wait_for_source"]);
export const key = (title: string) => title.trim().toLowerCase();

function failed(output: unknown, text: string): boolean {
  const type = (output as { type?: unknown } | null)?.type;
  return (typeof type === "string" && type.startsWith("error")) || isErrorText(text);
}

/** Only successful reads in this turn can supply a chart or citation. */
export function queryTitles(messages: ModelMessage[], originals: ReadonlyMap<string, string>, stepReads: StepResult[] = []) {
  const titles = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const p of m.content) {
      const title = p.type === "tool-call" ? (p.input as { title?: unknown } | null)?.title : undefined;
      if (p.type === "tool-call" && !NON_QUERY_TOOLS.has(p.toolName) && typeof title === "string" && title.trim()) titles.set(p.toolCallId, title);
    }
  }
  const out = new Map<string, string[]>();
  function add(title: string, id?: string) {
    const k = key(title);
    const calls = out.get(k) ?? [];
    if (id && !calls.includes(id)) calls.push(id);
    out.set(k, calls);
  }
  for (const m of messages) {
    if (m.role !== "tool") continue;
    for (const p of m.content) {
      const title = p.type === "tool-result" ? titles.get(p.toolCallId) : undefined;
      if (p.type !== "tool-result" || title === undefined) continue;
      const text = originals.get(p.toolCallId) ?? resultText(p.output);
      if (!failed(p.output, text)) add(title, p.toolCallId);
    }
  }
  for (const r of stepReads) {
    const title = (r.input as { title?: unknown } | null)?.title;
    if (NON_QUERY_TOOLS.has(r.toolName) || typeof title !== "string" || !title.trim() || failed(undefined, r.text)) continue;
    add(title, r.callId);
  }
  return out;
}
