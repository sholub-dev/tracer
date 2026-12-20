/** Tool names as registered on the server */
export const TOOL_NAMES = {
  SAVE_MONITOR: "save_monitor",
  DELETE_MONITOR: "delete_monitor",
  BEGIN_ANALYSIS: "begin_analysis",
  ASK_USER: "ask_user",
  FINDING: "report_finding",
  ALERT_SUMMARY: "report_alert_summary",
} as const;

/** AI SDK prefixes tool names with "tool-" on the client */
export const CLIENT_TOOL_NAMES = Object.fromEntries(
  Object.entries(TOOL_NAMES).map(([k, v]) => [k, `tool-${v}`]),
) as { [K in keyof typeof TOOL_NAMES]: `tool-${(typeof TOOL_NAMES)[K]}` };

/** Structural UIMessage shape so this module stays free of the `ai` dependency. */
type MessageLike = { role: string; parts?: ReadonlyArray<{ type: string }> };

/**
 * An analysis (post-mortem) assistant message: contains the begin_analysis
 * tool call or a finding card.
 */
export function isAnalysisMessage(msg: MessageLike): boolean {
  return msg.role === "assistant" && !!msg.parts && findAnalysisMarker(msg.parts) !== null;
}

/**
 * Resolve "summarize up to message `boundaryIdx`" to the number of leading
 * messages the summary hides (the session's summaryUpTo). Analysis messages
 * are too informative to dismiss: when the boundary is one, it stays visible —
 * the compact mutation still folds its pre-analysis tool work into the
 * summary, but the message itself is not hidden. Returns null when the
 * boundary is not an assistant message or nothing would be left to summarize.
 */
export function compactionUpTo(messages: ReadonlyArray<MessageLike>, boundaryIdx: number): number | null {
  const boundary = messages[boundaryIdx];
  if (boundary?.role !== "assistant") return null;
  if (!isAnalysisMessage(boundary)) return boundaryIdx + 1;
  return boundaryIdx >= 1 ? boundaryIdx : null;
}

/**
 * Where the analysis section begins in a message's parts: the begin_analysis
 * tool part if present, else the first finding card (a card
 * written without begin_analysis opens the section). Single source of truth for analysis-
 * boundary detection — splitAtAnalysis, analysisSectionParts, and the web
 * MessageParts renderer all build on it. Returns null when there is none.
 */
export type AnalysisMarkerPos =
  | { kind: "tool"; partIdx: number }
  | { kind: "card"; partIdx: number };

export function findAnalysisMarker(parts: ReadonlyArray<{ type: string }>): AnalysisMarkerPos | null {
  const toolIdx = parts.findIndex((p) => p.type === CLIENT_TOOL_NAMES.BEGIN_ANALYSIS);
  if (toolIdx !== -1) return { kind: "tool", partIdx: toolIdx };
  const cardIdx = parts.findIndex((p) => p.type === CLIENT_TOOL_NAMES.FINDING);
  return cardIdx !== -1 ? { kind: "card", partIdx: cardIdx } : null;
}

/**
 * Split a message's parts at the analysis marker: `before` is the working
 * section (reasoning, tool calls, intermediate text), `analysis` everything
 * after the marker; a card marker is the card part itself, so the card stays in the analysis. Returns null when the message has no analysis section.
 */
export function splitAtAnalysis<P extends { type: string }>(
  parts: ReadonlyArray<P>,
): { before: P[]; analysis: P[] } | null {
  const marker = findAnalysisMarker(parts);
  if (!marker) return null;
  if (marker.kind === "tool") {
    return { before: parts.slice(0, marker.partIdx), analysis: parts.slice(marker.partIdx + 1) };
  }
  return { before: parts.slice(0, marker.partIdx), analysis: parts.slice(marker.partIdx) };
}

/**
 * The message's parts from the analysis marker onward, marker included — a
 * render-only view of a kept compaction boundary that shows just the analysis
 * section. Unlike splitAtAnalysis, the marker stays so renderers that key the
 * analysis box off it still work. Returns null when there is no analysis
 * section.
 */
export function analysisSectionParts<P extends { type: string }>(parts: ReadonlyArray<P>): P[] | null {
  const marker = findAnalysisMarker(parts);
  if (!marker) return null;
  return parts.slice(marker.partIdx);
}

/** Allowed Google Cloud reads, shared with the activity display. */
export const GCP_READ_NAMES = [
  "list_log_entries", "list_log_names", "list_buckets", "list_views", "list_sinks", "list_log_scopes",
  "list_metric_descriptors", "list_time_series", "list_alert_policies", "list_alerts",
  "list_traces", "get_trace", "list_group_stats",
] as const;
