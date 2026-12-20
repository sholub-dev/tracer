import type { JSONValue, ModelMessage } from "ai";
import { TOOL_NAMES } from "@tracer-sh/shared";
import { CONFIG } from "../config.js";
import { TOOL_RESULT_TAG } from "../lib/fence.js";

const KEPT_TOOLS: ReadonlySet<string> = new Set([TOOL_NAMES.FINDING, TOOL_NAMES.BEGIN_ANALYSIS]);
const WRAPPER = `<${TOOL_RESULT_TAG}>\n`;
const STUB_LINES = 6;
const STUB_CHARS = 600;
const QUERY_CHARS = 400;

type Output = { type: string; value?: unknown };
type ResultPart = { type: "tool-result"; toolCallId: string; toolName: string; output: Output };

const isResult = (p: { type: string }): p is ResultPart => p.type === "tool-result";

function outputText(output: Output): string | undefined {
  if (output.type === "text" && typeof output.value === "string") return output.value;
  if (output.type === "json") return JSON.stringify(output.value);
  return undefined;
}

function stub(id: string, title: string, query: string, text: string): string {
  const body = text.startsWith(WRAPPER) ? text.slice(WRAPPER.length) : text;
  const first = body.split("\n").slice(0, STUB_LINES).join("\n").slice(0, STUB_CHARS);
  return `Cut from the context to save space. Call read_result with id "${id}" to inspect exact rows before citing numbers. Follow any continuation. ${title}${query ? ` (query: ${query.slice(0, QUERY_CHARS)})` : ""}: ${text.split("\n").length} lines. First lines:\n${first}`;
}

/**
 * Replaces old, long tool results with short stubs and keeps each original in `originals`.
 * Results before `questionStart` always shrink; in the question, those issued more than contextKeepSteps
 * assistant messages back at the last watermark move. A stub is shorter than the minimum, so masking twice changes nothing.
 */
export function maskContext(messages: ModelMessage[], questionStart: number, originals: Map<string, string>): ModelMessage[] {
  const { contextKeepSteps, contextMaskEverySteps, contextMaskMinChars } = CONFIG;
  const steps = messages.filter((m, i) => i >= questionStart && m.role === "assistant").length;
  const watermark = Math.floor(steps / contextMaskEverySteps) * contextMaskEverySteps - contextKeepSteps;
  const titles = new Map<string, string>();
  const queries = new Map<string, string>();
  const issuedAt = new Map<string, number>();
  // Cap only the repeated context footprint. A single new observation always
  // reaches the model intact. Retain the most recent readings at stable boundaries.
  let remaining: number = CONFIG.contextResultBytes;
  const compact = new Set<string>();
  const bytes = new TextEncoder();
  for (let i = messages.length - 1; i >= questionStart && i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "tool") continue;
    for (const part of msg.content) {
      if (!isResult(part) || KEPT_TOOLS.has(part.toolName)) continue;
      const text = outputText(part.output);
      if (!text || text.length < contextMaskMinChars) continue;
      const size = bytes.encode(text).length;
      if (remaining < size && remaining !== CONFIG.contextResultBytes) compact.add(part.toolCallId);
      else remaining -= size;
    }
  }
  let k = -1;
  messages.forEach((m, i) => {
    if (m.role !== "assistant" || typeof m.content === "string") return;
    if (i >= questionStart) k++;
    for (const p of m.content) {
      if (p.type !== "tool-call") continue;
      issuedAt.set(p.toolCallId, i >= questionStart ? k : -1);
      const query = (p.input as { query?: unknown } | null)?.query;
      if (typeof query === "string") queries.set(p.toolCallId, query.replace(/\s+/g, " "));
      titles.set(p.toolCallId, String((p.input as { title?: unknown } | null)?.title || p.toolName));
    }
  });
  return messages.map((m) => {
    if (m.role !== "tool") return m;
    let changed = false;
    const content = m.content.map((p) => {
      if (!isResult(p)) return p;
      const at = issuedAt.get(p.toolCallId);
      if (KEPT_TOOLS.has(p.toolName)) {
        // The copies of cited results serve the card of their own question; a later question reads the stubs.
        const value = p.output.value;
        if (at !== -1 || p.output.type !== "json" || value === null || typeof value !== "object" || !("cited" in value)) return p;
        const { cited: _, ...rest } = value as Record<string, JSONValue>;
        changed = true;
        return { ...p, output: { type: "json" as const, value: rest } };
      }
      if (at === undefined || (at >= 0 && at >= watermark && !compact.has(p.toolCallId))) return p;
      const text = outputText(p.output);
      if (text === undefined || text.length < contextMaskMinChars) return p;
      originals.set(p.toolCallId, text);
      changed = true;
      return { ...p, output: { type: "text" as const, value: stub(p.toolCallId, titles.get(p.toolCallId) ?? p.toolName, queries.get(p.toolCallId) ?? "", text) } };
    });
    return changed ? { ...m, content } : m;
  });
}

/** The messages with every stubbed result put back, so a reviewer reads what the model first read. */
export function restoreContext(messages: ModelMessage[], originals: Map<string, string>): ModelMessage[] {
  return messages.map((m) => {
    if (m.role !== "tool") return m;
    let changed = false;
    const content = m.content.map((p) => {
      const text = isResult(p) ? originals.get(p.toolCallId) : undefined;
      if (text === undefined) return p;
      changed = true;
      return { ...p, output: { type: "text" as const, value: text } };
    });
    return changed ? { ...m, content } : m;
  });
}
