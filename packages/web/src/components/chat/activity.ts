import type { UIMessage } from "ai";
import { cardRejected, CLIENT_TOOL_NAMES, findingFromMessages } from "@tracer-sh/shared";
import { providerLabel } from "../../lib/providers";
import { displayQueryData, isProviderTool, providerOf, stepTitle, type ToolPart } from "./ToolParts";

/**
 * Whether a saved reply that ends on a finished tool call holds its answer. A tool can follow the answer (a timer, a
 * status or alert report), so a card, or text after the last query, completes it. A reply that began its analysis owes a
 * card, and one that ends on a query has no answer yet.
 */
export function endsAnswered(reply: UIMessage): boolean {
  const parts = reply.parts;
  if ((parts.at(-1) as { state?: string } | undefined)?.state !== "output-available") return false;
  if (findingFromMessages([reply])) return true;
  if (parts.some((p) => p.type === CLIENT_TOOL_NAMES.BEGIN_ANALYSIS)) return false;
  const lastQuery = parts.findLastIndex((p) => isProviderTool(p.type));
  return parts.slice(lastQuery + 1).some((p) => p.type === "text" && p.text.trim() !== "");
}

export interface ActivityStatus {
  label: string;
  /** The effort so far: tool calls made or running, and where they went. Empty before the first call. */
  effort: string;
  /** Whether work is still going: the line shows a spinner and the live label. */
  running: boolean;
}

const settled = (p: ToolPart) => p.state === "output-available" || p.state === "output-error";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function effortOf(steps: ToolPart[]): string {
  if (!steps.length) return "";
  const names = [...new Set(steps.map((p) => providerOf(p.type)).filter(name => name !== "Local analysis" && name !== "Tool").map(name => providerLabel(name)))];
  const running = steps.filter((p) => !settled(p)).length;
  const failed = steps.filter((p) => p.state === "output-error").length;
  const calls = plural(steps.length, "tool call");
  return [running ? `${calls}, ${running} running` : calls, names.length === 0 ? "" : names.length === 1 ? names[0] : plural(names.length, "provider"), failed ? `${failed} failed` : ""].filter(Boolean).join(" · ");
}

/** The one line that stands for a reply's work: what runs now while it runs, the effort in tool calls and providers beside it. */
export function activityStatus(parts: UIMessage["parts"], isAnimating: boolean): ActivityStatus {
  const steps = parts.filter((p) => isProviderTool(p.type)) as ToolPart[];
  const effort = effortOf(steps);
  if (isAnimating) {
    const last = parts.findLast(p => p.type !== "step-start") as ToolPart | undefined;
    const open = steps.findLast((p) => !settled(p));
    const now = (label: string): ActivityStatus => ({ label, effort, running: true });
    if (open) return now(`${providerLabel(providerOf(open.type))} · ${displayQueryData(stepTitle(open, providerOf(open.type)))}`);
    if (last?.type === CLIENT_TOOL_NAMES.FINDING) {
      // The public stream keeps the draft private throughout writing and verification.
      if (!settled(last)) return now("Preparing and checking the answer");
      if (last.state === "output-error" || cardRejected(last.output)) return now("Rechecking the evidence");
      return now("Finishing up");
    }
    if (last?.type === CLIENT_TOOL_NAMES.BEGIN_ANALYSIS) return now("Checking the conclusion");
    if (last && isProviderTool(last.type)) return now("Reviewing results");
    if (last?.type === "text") return now("Writing the answer");
    if (last?.type === "reasoning") return now("Thinking");
    if (last?.type?.startsWith("tool-")) return now("Working");
    return now(steps.length ? "Thinking" : "Starting");
  }
  return { label: effort || "Worked on it", effort: "", running: false };
}
