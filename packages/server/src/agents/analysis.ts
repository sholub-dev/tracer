import type { UIMessage } from "ai";
import { CLIENT_TOOL_NAMES, findingFromMessages, findingMarkdown, turnStart } from "@tracer-sh/shared";

interface MessagePart {
  toolCallId?: string;
  toolName?: string;
  type: string;
  text?: string;
  input?: { query?: string };
  output?: { parts?: Array<{ type?: string; query?: string; results?: unknown; totalRows?: number; observedAt?: number; window?: { begin: number; end: number } }>; analysis?: string };
}

interface QueryRecord {
  /** Identify an individual query in a multi-part tool result. */
  call?: string;
  part?: number;
  tool: string;
  query: string;
  results: unknown;
  observedAt?: number;
  window?: { begin: number; end: number };
  /** Set when the saved session keeps only the first rows of `results`. */
  totalRows?: number;
}

/** Cap a single result payload so large timeseries don't bloat the response. */
const MAX_RESULT_CHARS = 4000;

/**
 * Render a provider query tool part (e.g. `tool-execute_nrql`) as a markdown
 * block, and push its query+results onto `queries`. These parts carry the actual
 * evidence (the executed query and its rows), so they belong in the analysis —
 * not just the prose around them.
 */
export function renderToolPart(p: MessagePart, queries: QueryRecord[]): string {
  const tool = p.toolName ?? p.type.replace(/^tool-/, "");
  const queryParts = (p.output?.parts ?? []).filter((x) => typeof x?.query === "string" && (!x.type || x.type === "query"));

  // Always record the saved raw rows for programmatic consumers (the `queries`
  // array in the `--json` envelope). These never go into the prose below.
  for (const [part, qp] of queryParts.entries()) {
    queries.push({
      tool,
      ...(p.toolCallId && { call: p.toolCallId, part }),
      query: qp.query ?? p.input?.query ?? "",
      results: qp.results,
      ...(qp.observedAt && { observedAt: qp.observedAt }),
      ...(qp.window && { window: qp.window }),
      ...(typeof qp.totalRows === "number" && { totalRows: qp.totalRows }),
    });
  }

  const queryText = queryParts
    .map((qp) => qp.query ?? p.input?.query ?? "")
    .filter((q): q is string => !!q)
    .join("\n---\n");

  // Prefer the provider's formatted summary — the same compact, already
  // downsampled/aggregated view the model reasoned over. This keeps raw
  // timeseries arrays OUT of the prose analysis (they bloat the output and get
  // tail-clipped when piped through a shell), while the full rows stay in
  // `queries` for anyone who passes `--json`.
  if (p.output?.analysis) {
    if (queryParts.length === 0 && p.input?.query) {
      queries.push({ tool, query: p.input.query, results: p.output.analysis });
    }
    // Show the same query in the prose that we recorded in `queries`: prefer the
    // per-part text, else fall back to the tool's top-level input query.
    const displayQuery = queryText || p.input?.query || "";
    return `Query (${tool}):${displayQuery ? `\n\`\`\`\n${displayQuery}\n\`\`\`` : ""}\nResult:\n${p.output.analysis}`;
  }

  // Fallback: no formatted summary available — emit capped raw JSON per part.
  const blocks: string[] = [];
  for (const qp of queryParts) {
    const query = qp.query ?? p.input?.query ?? "";
    let resultStr: string;
    try {
      resultStr = JSON.stringify(qp.results) ?? "No result";
    } catch {
      resultStr = String(qp.results);
    }
    if (resultStr.length > MAX_RESULT_CHARS) {
      resultStr = `${resultStr.slice(0, MAX_RESULT_CHARS)} …[truncated, full rows in queries]`;
    }
    blocks.push(`Query (${tool}):\n\`\`\`\n${query}\n\`\`\`\nResult:\n\`\`\`json\n${resultStr}\n\`\`\``);
  }
  return blocks.join("\n\n");
}

/**
 * Extract the final analysis from a completed session's messages.
 *
 * The agent marks its conclusion by calling the `begin_analysis` tool, persisted
 * as a part of type `tool-begin_analysis`. Everything after the marker of the last message that has one
 * is the final Analysis: text interleaved with provider query tool parts. We
 * serialize both, in order, so the analysis includes the queries and their
 * results (not just the prose). If the agent answered without the marker, fall
 * back to the text after the last tool call. Result blocks become plain references. Also returns the queries as a
 * structured array for programmatic consumers.
 */
export function extractAnalysis(messages: UIMessage[]): { analysis: string; queries: QueryRecord[] } {
  // Only the latest turn: an earlier question's marker and finding do not belong to this answer.
  const turn = messages.slice(turnStart(messages));
  const assistantParts: MessagePart[] = [];
  for (const m of turn) {
    if (m.role !== "assistant") continue;
    for (const p of m.parts as MessagePart[]) assistantParts.push(p);
  }

  // The begin_analysis call of the last message that has one; a card without it is added from the finding below.
  let markerIdx = -1;
  let offset = 0;
  for (const m of turn) {
    if (m.role !== "assistant") continue;
    const idx = m.parts.findIndex((p) => p.type === CLIENT_TOOL_NAMES.BEGIN_ANALYSIS);
    if (idx >= 0) markerIdx = offset + idx;
    offset += m.parts.length;
  }

  const isTool = (p: MessagePart) => p.type.startsWith("tool-") || p.type === "dynamic-tool";
  const queries: QueryRecord[] = [];
  const segments: string[] = [];

  if (markerIdx >= 0) {
    // The ledger follows evidence collection. Return the supporting rows without repeating them in prose.
    for (const p of assistantParts.slice(0, markerIdx)) if (isTool(p)) renderToolPart(p, queries);
    for (const p of assistantParts.slice(markerIdx + 1)) {
      if (p.type === "text") {
        if (p.text?.trim()) segments.push(p.text);
      } else if (isTool(p) && p.type !== CLIENT_TOOL_NAMES.BEGIN_ANALYSIS) {
        const block = renderToolPart(p, queries);
        if (block) segments.push(block);
      }
    }
  } else {
    // The answer is the last run of text with no tool call inside it; text between queries is narration, and a
    // tool call after the answer (a timer, a question) does not hide it.
    const lastAssistant = [...turn].reverse().find((m) => m.role === "assistant");
    const parts = (lastAssistant?.parts as MessagePart[] | undefined) ?? [];
    const lastText = parts.map((p) => p.type === "text" && !!p.text?.trim()).lastIndexOf(true);
    const lastTool = parts.slice(0, lastText + 1).map(isTool).lastIndexOf(true);
    for (const p of parts.slice(lastTool + 1, lastText + 1)) {
      if (p.type === "text" && p.text?.trim()) segments.push(p.text);
    }
    // A text answer has no marker, but its queries still belong in the structured output.
    for (const p of assistantParts) if (isTool(p)) renderToolPart(p, queries);
  }

  const finding = findingFromMessages(turn);
  const reviewed = assistantParts.some(p => p.type === "tool-report_finding" && p.output && typeof p.output === "object" && ("withheld" in p.output || "proof" in p.output || "audited" in p.output || "followUp" in p.output));
  if (reviewed) return { analysis: finding ? findingMarkdown(finding) : "Investigation incomplete", queries };
  if (finding) segments.unshift(findingMarkdown(finding));
  return { analysis: segments.join("\n\n").trim(), queries };
}

/** API execution status describes the run. This separate field describes the evidence checks on the last turn only. */
export function answerReview(messages: UIMessage[]) {
  const turn = messages.slice(turnStart(messages));
  for (const m of [...turn].reverse()) {
    if (m.role !== "assistant") continue;
    for (const p of [...m.parts].reverse()) {
      if (p.type !== "tool-report_finding" || !("state" in p)) continue;
      if (p.state !== "output-available") return { state: "incomplete" };
      const result = p.output as { recorded?: boolean; audited?: boolean; withheld?: boolean; unchecked?: string };
      if (result?.recorded === false || result?.withheld || result?.unchecked) return { state: "incomplete" };
      if (result?.recorded && result.audited && findingFromMessages(turn)) return { state: "reviewed" };
      return { state: "unreviewed" };
    }
  }
  return { state: "unreviewed" };
}
