import { useQuery } from "@tanstack/react-query";
import { GCP_READ_NAMES, protectedText, redactSecrets } from "@tracer-sh/shared";
import { useTRPC } from "../../lib/trpc";
import { AttachmentSession } from "../../lib/attachments";
import { memo, useContext, useState, useRef, type ReactNode } from "react";
import { AlertCircle, ClipboardCheck, Copy, History, Send, Timer, type LucideIcon } from "lucide-react";
import { CLIENT_TOOL_NAMES, isPlainObject } from "@tracer-sh/shared";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { Markdown } from "../../lib/markdown";
import ResultView, { JsonTree } from "../charts/ResultView";
import { hasErrorOutput } from "../../lib/chat-utils";
import { MonitorSavedCard, type MonitorSavedOutput } from "../monitors/MonitorSavedCard";
import { FoldTrigger } from "../common/FoldTrigger";
import { ProviderDot } from "../common/ProviderDot";
import { IconButton } from "../common/IconButton";
import { copyText } from "./MessageActions";
import { ReasoningBlock } from "./ReasoningBlock";
import { AlertIssues } from "./AlertIssues";
import { providerLabel } from "../../lib/providers";
import { smallToolLabel } from "../../lib/tool-label";

export interface ToolPart {
  type: string;
  toolCallId?: string;
  state?: string;
  output?: unknown;
  errorText?: string;
  input?: Record<string, unknown>;
}

/** A saved sub-agent output part. */
type QueryPart = {
  type: "query"; query: string; results: unknown; totalRows?: number;
  observationId?: string; observedAt?: number; window?: { begin: number; end: number };
};

type ProgressPart =
  | QueryPart
  | { type: "text"; content: string }
  | { type: "reasoning"; content: string };

interface SubAgentOutput {
  coverage?: string;
  observationId?: string;
  analysis?: string;
  parts?: ProgressPart[];
  error?: string;
}

const SMALL_TOOLS: Record<string, { done: string; errorLabel: string; icon: LucideIcon }> = {
  "tool-read_past_session": { done: "Read a past investigation", errorLabel: "Past investigation not available", icon: History },
  "tool-report_issue_status": { done: "Reported alert status", errorLabel: "Alert status not recorded", icon: ClipboardCheck },
  "tool-report_alert_summary": { done: "Reported alert summary", errorLabel: "Alert summary not recorded", icon: ClipboardCheck },
  "tool-dismiss_alert": { done: "Alert already closed, dismissed", errorLabel: "Alert not dismissed", icon: ClipboardCheck },
  "tool-post_slack_message": { done: "Posted to Slack", errorLabel: "Slack post failed", icon: Send },
  "tool-set_timer": { done: "Follow-up timer set", errorLabel: "Follow-up timer not set", icon: Timer },
};

const MONITOR_TOOLS = new Set<string>([CLIENT_TOOL_NAMES.SAVE_MONITOR, CLIENT_TOOL_NAMES.DELETE_MONITOR]);

// A new tool must not inherit a provider it never queried.
const PROVIDER_BY_TOOL: Record<string, string> = {
  ...Object.fromEntries(GCP_READ_NAMES.map(name => ["tool-" + name, "gcp"])),
  "tool-analyze_evidence": "Local analysis",
  "tool-test_alert": "newrelic",
  "tool-execute_nrql": "newrelic",
  "tool-test_cause": "newrelic",
  "tool-check_service_health": "newrelic", // saved cards from the legacy health tool
  "tool-list_nr_issues": "newrelic",
  "tool-list_nr_alert_conditions": "newrelic",
  "tool-ack_nr_issue": "newrelic",
  "tool-close_nr_issue": "newrelic",
  "tool-execute_hogql": "posthog",
  "tool-get_jira_issue": "jira",
  "tool-add_jira_comment": "jira",
};

export const providerOf = (type: string) => PROVIDER_BY_TOOL[type] ?? "Tool";

/** Parts that never render: the analysis marker, removed propose_monitor drafts, read_result, and report_finding (shown as a card). */
export function isHiddenPart(part: { type: string }) {
  return (
    part.type === CLIENT_TOOL_NAMES.BEGIN_ANALYSIS ||
    part.type === "tool-propose_monitor" ||
    part.type === "tool-read_result" ||
    part.type === "step-start" ||
    part.type === "tool-report_finding"
  );
}

export const isAskPart = (type: string) => type === CLIENT_TOOL_NAMES.ASK_USER;

export function isProviderTool(type: string) {
  return type.startsWith("tool-") && !(type in SMALL_TOOLS) && !MONITOR_TOOLS.has(type) && !isHiddenPart({ type }) && !isAskPart(type);
}

function isSubAgentOutput(output: unknown): output is SubAgentOutput {
  if (!output || typeof output !== "object" || Array.isArray(output)) return false;
  return "parts" in output || "error" in output;
}

/** Ordered parts of a provider tool's saved output. */
function stepParts(part: ToolPart): ProgressPart[] {
  const output = part.state === "output-available" ? part.output : undefined;
  if (isSubAgentOutput(output)) return output.parts ?? [];
  return [];
}

export function stepTitle(part: ToolPart, provider: string): string {
  const title = part.input?.title ?? part.input?.task;
  if (typeof title === "string" && title.trim()) return title.trim();
  if (part.type === "tool-get_jira_issue") return `Jira issue ${String(part.input?.issueKey ?? "")}`.trim();
  if (part.type === "tool-add_jira_comment") return `Comment on ${String(part.input?.issueKey ?? "Jira")}`;
  if (part.type === "tool-list_nr_issues") return "Alert issues";
  if (part.type === "tool-ack_nr_issue") return `Acknowledge issue ${String(part.input?.issueId ?? "")}`.trim();
  if (part.type === "tool-close_nr_issue") return `Close issue ${String(part.input?.issueId ?? "")}`.trim();
  if (provider === "gcp") return part.type.slice(5).replace(/_/g, " ");
  return "Query";
}

function isRowResult(results: unknown): boolean {
  return Array.isArray(results) && results.length > 0 && results.every((r) => r !== null && typeof r === "object");
}

// A tool that returns its records as rows, or as one `{ key: rows }` field, shows them like a query result.
function rowsOf(output: unknown): unknown[] | null {
  if (isRowResult(output)) return output as unknown[];
  if (!isPlainObject(output) || isSubAgentOutput(output)) return null;
  const values = Object.values(output);
  const lists = values.filter(Array.isArray);
  const rows = lists[0];
  const others = values.filter((v) => !Array.isArray(v));
  const primitive = (v: unknown) => v === null || typeof v !== "object";
  return lists.length === 1 && rows.every(isPlainObject) && others.every(primitive) ? rows : null;
}

function inputText(part: ToolPart): string | null {
  if (typeof part.input?.query === "string") return part.input.query;
  if (part.state !== "output-available" || providerOf(part.type) === "jira") return null;
  return part.input && Object.keys(part.input).some(k => k !== "title") ? JSON.stringify(displayQueryData(part.input), null, 2) : null;
}

// Opening the query timeline should not put credentials or contact details on screen.
const displayedResults = new WeakMap<object, unknown>();
export function displayQueryData(value: unknown): unknown {
  if (value && typeof value === "object") {
    if (!displayedResults.has(value)) displayedResults.set(value, maskData(value));
    return displayedResults.get(value);
  }
  return maskData(value);
}

function maskData(value: unknown): unknown {
  if (typeof value === "string") {
    if (!protectedText(value)) return value;
    const masked = redactSecrets(value).replace(/[\w.+-]+@[\w.-]+/g, "[email]");
    return protectedText(masked) ? "[redacted]" : masked;
  }
  if (Array.isArray(value)) return value.map(maskData);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [displayQueryData(key), /^(?:password|passwd|secret|token|api[_-]?key|authorization)$/i.test(key) ? "[redacted]" : maskData(item)]));
}

export const QueryBlock = memo(function QueryBlock({ query }: { query: string }) {
  const displayed = String(displayQueryData(query));
  return (
    <div className="relative">
      <pre className="max-h-64 overflow-auto rounded-md border bg-background py-2.5 pr-11 pl-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-ink-2">
        <code>{displayed}</code>
      </pre>
      <IconButton label="Copy query" size="icon-xs" className="absolute top-1.5 right-1.5 text-muted-foreground" onClick={() => copyText(displayed, "Query copied")}>
        <Copy />
      </IconButton>
    </div>
  );
});

function ReadingTime({ reading }: { reading: QueryPart }) {
  const { observedAt, window } = reading;
  if (!observedAt && !window) return null;
  const format = (ms: number) => new Date(ms).toLocaleString(undefined, { timeZoneName: "short" });
  return <div className="mb-1 text-xs text-muted-foreground">
    {observedAt && <div>Retrieved {format(observedAt)}</div>}
    {window && <div>Window {format(window.begin)} – {format(window.end)}</div>}
  </div>;
}

function SavedRows({ reading, provider }: { reading: QueryPart; provider: string }) {
  const trpc = useTRPC();
  const sessionId = useContext(AttachmentSession);
  const [open, setOpen] = useState(false);
  const saved = useQuery(trpc.sessions.observation.queryOptions({ sessionId, id: reading.observationId! }, { enabled: open, gcTime: 0, staleTime: Infinity }));
  return <>
    <ResultView data={saved.data ? displayQueryData(saved.data.rows) : reading.results} totalRows={saved.data ? undefined : reading.totalRows} provider={provider} query={reading.query} />
    {!saved.data && <button type="button" disabled={saved.isFetching} className="text-xs text-primary hover:underline"
      onClick={() => open ? void saved.refetch() : setOpen(true)}>
      {saved.isFetching ? "Loading rows…" : open ? "Saved rows unavailable. Retry" : "Load all saved rows"}
    </button>}
  </>;
}

function QueryDisclosure({ query, provider, reading }: { query: string; provider: string; reading?: QueryPart }) {
  const label = providerLabel(provider);
  return (
    <Collapsible className="contents">
      <FoldTrigger chevronEnd aria-label={`${label} query`}
        className="ml-auto flex shrink-0 items-center gap-1 rounded py-1 text-xs text-muted-foreground hover:text-foreground">
        {label}
      </FoldTrigger>
      <CollapsibleContent className="mt-1 min-w-0 basis-full">
        {reading && <ReadingTime reading={reading} />}
        <QueryBlock query={query} />
      </CollapsibleContent>
    </Collapsible>
  );
}

function StepHeader({ part, children }: { part: ToolPart; children: ReactNode }) {
  const provider = providerOf(part.type);
  const parts = stepParts(part);
  const reading = parts.find(p => p.type === "query");
  const query = reading?.query ?? inputText(part);
  return (
    <div className="flex flex-wrap items-baseline gap-x-3">
      {children}
      {query ? <QueryDisclosure reading={reading} provider={provider} query={query} /> :
        <span className="shrink-0 text-xs text-muted-foreground">{providerLabel(provider)}</span>}
    </div>
  );
}

function ErrorLine({ children }: { children: string }) {
  return (
    <p role="alert" className="flex items-start gap-2 text-[13px]/[18px] text-destructive">
      <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      {children}
    </p>
  );
}

function Narration({ content, isAnimating }: { content: string; isAnimating: boolean }) {
  if (!content.trim()) return null;
  return <Markdown text={content} isAnimating={isAnimating} className="max-w-[68ch] text-sm leading-relaxed text-ink-2" />;
}

function ProgressItems({ parts, isAnimating, provider }: { parts: ProgressPart[]; isAnimating: boolean; provider: string }) {
  const firstQuery = parts.findIndex(p => p.type === "query");
  return (
    <>
      {parts.map((p, i) => {
        if (p.type === "query") {
          return (
            <div key={i} className="space-y-2">
              {i !== firstQuery && p.query && <div className="flex flex-wrap"><QueryDisclosure reading={p} provider={provider} query={p.query} /></div>}
              {p.observationId && p.totalRows && Array.isArray(p.results) && p.totalRows > p.results.length
                ? <SavedRows key={p.observationId} reading={p} provider={provider} />
                : <ResultView data={p.results} totalRows={p.totalRows} provider={provider} query={p.query} />}
            </div>
          );
        }
        if (p.type === "reasoning") return <ReasoningBlock key={i} content={p.content} isAnimating={isAnimating} />;
        return <Narration key={i} content={p.content} isAnimating={isAnimating} />;
      })}
    </>
  );
}

interface JiraIssueView {
  key: string;
  summary: string;
  description: string | null;
  status: string;
  issueType: string | null;
  priority: string | null;
  assignee: string | null;
  reporter: string | null;
  labels?: string[];
  components?: string[];
  fixVersions?: string[];
  created: string | null;
  updated: string | null;
  dueDate: string | null;
  resolution: string | null;
  comments?: Array<{ id: string | null; author: string | null; body: string | null; created: string | null }>;
}

function jiraIssueOf(o: unknown): JiraIssueView | null {
  const issue = o && typeof o === "object" && "issue" in o ? (o as { issue: unknown }).issue : null;
  return issue && typeof issue === "object" ? (issue as JiraIssueView) : null;
}

function jiraCommentUrl(o: unknown): string | null {
  const r = (o ?? {}) as { posted?: unknown; url?: unknown };
  if (r.posted !== true || typeof r.url !== "string") return null;
  try { return new URL(r.url).protocol === "https:" ? r.url : null; } catch { return null; }
}

const jiraDate = (s: string | null) => (s ? s.slice(0, 10) : null);

const JiraIssueCard = memo(function JiraIssueCard({ issue }: { issue: JiraIssueView }) {
  // Older chats stored a slimmer issue shape, so every list may be missing.
  const labels = issue.labels ?? [];
  const comments = issue.comments ?? [];
  const rows = ([
    ["Type", issue.issueType],
    ["Priority", issue.priority],
    ["Assignee", issue.assignee],
    ["Reporter", issue.reporter],
    ["Resolution", issue.resolution],
    ["Due", jiraDate(issue.dueDate)],
    ["Created", jiraDate(issue.created)],
    ["Updated", jiraDate(issue.updated)],
    ["Components", issue.components?.length ? issue.components.join(", ") : null],
    ["Fix versions", issue.fixVersions?.length ? issue.fixVersions.join(", ") : null],
  ] as Array<[string, string | null]>).filter((r): r is [string, string] => !!r[1]);

  return (
    <div className="space-y-3 rounded-lg border bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-jira">{issue.key}</span>
        <span className="inline-flex h-5 items-center rounded-md bg-muted px-2 text-xs font-medium text-ink-2">{issue.status}</span>
      </div>
      <p className="font-medium text-pretty">{issue.summary}</p>
      {rows.length > 0 && (
        <dl className="grid grid-cols-[6rem_1fr] gap-x-4 gap-y-1 text-[13px]/[18px] sm:grid-cols-[6rem_1fr_6rem_1fr]">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="min-w-0 truncate">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {labels.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label="Labels">
          {labels.map((l) => (
            <li key={l} className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-ink-2">{l}</li>
          ))}
        </ul>
      )}
      {issue.description && <p className="border-t pt-3 whitespace-pre-wrap text-ink-2">{issue.description}</p>}
      {comments.length > 0 && (
        <div className="space-y-2 border-t pt-3">
          <p className="text-xs text-muted-foreground">Comments ({comments.length})</p>
          {comments.map((c, i) => (
            <div key={c.id ?? i} className="text-[13px]/[18px]">
              <p className="text-muted-foreground">
                <span className="font-medium text-foreground">{c.author ?? "Unknown"}</span>
                {jiraDate(c.created) && <> · {jiraDate(c.created)}</>}
              </p>
              {c.body && <p className="whitespace-pre-wrap text-ink-2">{c.body}</p>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

function stepError(part: ToolPart): string | null {
  if (part.state === "output-error") return part.errorText ?? "The query failed";
  const output = part.state === "output-available" ? part.output : undefined;
  return isSubAgentOutput(output) && output.error ? output.error : null;
}

function StepBody({ part, isAnimating }: { part: ToolPart; isAnimating: boolean }) {
  const complete = part.state === "output-available";
  const running = !complete && isAnimating;
  const output = complete ? part.output : undefined;

  const error = stepError(part);
  if (error) return <ErrorLine>{String(displayQueryData(error))}</ErrorLine>;

  if (complete && part.type === "tool-get_jira_issue") {
    const issue = jiraIssueOf(output);
    if (issue) return <JiraIssueCard issue={issue} />;
  }
  if (complete && part.type === "tool-add_jira_comment") {
    const url = jiraCommentUrl(output);
    if (url) {
      return (
        <p className="text-sm text-ink-2">
          Comment posted.{" "}
          <a href={url} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-4 hover:underline">
            View in Jira
          </a>
        </p>
      );
    }
  }

  const parts = stepParts(part).map(p => p.type === "query" ? { ...p, results: displayQueryData(p.results) } : p);
  if (parts.length > 0 || !complete) {
    return <>
      {isSubAgentOutput(output) && output.coverage && !output.observationId &&
        <ErrorLine>Original results could not be saved. Only the preview is available.</ErrorLine>}
      <ProgressItems parts={parts} isAnimating={running} provider={providerOf(part.type)} />
    </>;
  }

  // Raw outputs: GCP MCP results, New Relic issue actions and pre-progress sessions.
  const result = displayQueryData(output);
  const alerts = part.type === "tool-list_nr_issues" && isPlainObject(result) && !hasErrorOutput(result) &&
    Array.isArray(result.issues) && result.issues.every(isPlainObject) ? (
      <AlertIssues issues={result.issues} entityName={typeof result.entityName === "string" ? result.entityName : undefined} hours={typeof result.sinceHours === "number" ? result.sinceHours : undefined}
        truncated={result.truncated === true} />
    ) : null;
  return alerts ?? (result != null && <ResultView data={result} provider={providerOf(part.type)} />);
}

type StepProps = { part: ToolPart; isAnimating: boolean };

// The AI SDK clones the streaming message per chunk, so part identity changes even when nothing read here did.
function stepPropsEqual(prev: StepProps, next: StepProps): boolean {
  const a = prev.part;
  const b = next.part;

  if (a.toolCallId !== b.toolCallId || a.type !== b.type || a.state !== b.state) return false;
  if (a.state !== "output-available" && a.state !== "output-error" && prev.isAnimating !== next.isAnimating) return false;
  return a.output === b.output && a.errorText === b.errorText && a.input?.task === b.input?.task && a.input?.query === b.input?.query && a.input?.title === b.input?.title;
}

// Keep results visible as they arrive. Each query can be inspected independently.
export const ProviderStep = memo(function ProviderStep({ part, isAnimating }: StepProps) {
  const provider = providerOf(part.type);
  const settled = part.state === "output-available" || part.state === "output-error";
  const failed = !!stepError(part);
  return (
    <li data-call={part.toolCallId} className="animate-in fade-in duration-200">
      <Collapsible defaultOpen>
        <StepHeader part={part}>
          <FoldTrigger
            chevronEnd
            chevronClassName="text-muted-foreground"
            className="-ml-1.5 flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left hover:text-foreground"
          >
            <ProviderDot provider={provider} className={cn(failed && "bg-destructive")} />
            {failed && <span className="sr-only">Failed: </span>}
            <span className={cn("min-w-0 text-sm font-medium [overflow-wrap:anywhere]", failed && "text-muted-foreground")}>{String(displayQueryData(stepTitle(part, provider)))}</span>
            {!settled && !isAnimating && <span className="shrink-0 text-xs text-muted-foreground">Stopped</span>}
          </FoldTrigger>
        </StepHeader>
        <CollapsibleContent className="mt-2 space-y-2 sm:ml-4">
          <StepBody part={part} isAnimating={isAnimating} />
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}, stepPropsEqual);

/** A cited read moves below the answer when it is ready. Use the same
 * disclosure, redaction and result renderer as the live step. */
export function ResultCard({ part, inline = false }: { part: ToolPart; inline?: boolean }) {
  const provider = providerOf(part.type);
  return (
    <div data-call={part.toolCallId} className={inline ? "mt-4 border-y py-3" : "rounded-xl border bg-card p-4 font-sans text-base leading-normal shadow-sm max-sm:px-3"}>
      <StepHeader part={part}>
        <p className="min-w-0 flex-1 text-sm font-medium break-words text-foreground">{String(displayQueryData(stepTitle(part, provider)))}</p>
      </StepHeader>
      <div className="mt-2 space-y-2"><StepBody part={part} isAnimating={false} /></div>
    </div>
  );
}

/** The results a finished step holds, one per query or one for a tool that returns rows. */
export function stepResults(part: ToolPart): Array<{ data: unknown; totalRows?: number; query?: string }> {
  if (stepError(part)) return [];
  const queries = stepParts(part).flatMap((p) => (p.type === "query" ? [{ data: p.results, totalRows: p.totalRows, query: p.query }] : []));
  if (queries.length) return queries;
  const rows = rowsOf(part.output);
  return rows ? [{ data: rows }] : [];
}

function StoppedLine() {
  return <p className="text-[13px]/[18px] text-muted-foreground">Stopped</p>;
}

/** Monitor saves, small tool lines (timer, triage reports) and anything else that is not a provider query. */
export const OtherToolPart = memo(function OtherToolPart({ part, isAnimating }: { part: ToolPart; isAnimating: boolean }) {
  // Outputs present on mount come from history, not a save that just happened.
  const savedLive = useRef(part.state !== "output-available").current;

  if (MONITOR_TOOLS.has(part.type)) {
    if (part.state === "output-available") return <MonitorSavedCard output={(part.output ?? {}) as MonitorSavedOutput} fresh={savedLive} />;
    if (part.state === "output-error") return <ErrorLine>{part.errorText ?? "Monitor save failed"}</ErrorLine>;
    return isAnimating ? null : <StoppedLine />;
  }

  const spec = SMALL_TOOLS[part.type];
  if (!spec) return null;
  if (part.state === "output-error") return <ErrorLine>{`${spec.errorLabel}: ${part.errorText ?? "failed"}`}</ErrorLine>;
  if (part.state !== "output-available") return isAnimating ? null : <StoppedLine />;
  const failed = hasErrorOutput(part.output);
  const Icon = failed ? AlertCircle : spec.icon;
  return (
    <Collapsible>
      <FoldTrigger
        chevronEnd
        chevronClassName="mt-0.5 text-muted-foreground"
        className={cn(
          "-ml-1.5 flex max-w-full items-start gap-2 rounded-md px-1.5 py-1 text-left text-[13px]/[18px] hover:text-foreground",
          failed ? "text-destructive" : "text-ink-2",
        )}
      >
        <Icon className={cn("mt-0.5 size-3.5 shrink-0", !failed && "text-muted-foreground")} aria-hidden="true" />
        <span className="min-w-0">{smallToolLabel(part, spec)}</span>
      </FoldTrigger>
      <CollapsibleContent>
        <div className="mt-1 ml-4 rounded-md border bg-background px-3 py-2 font-mono text-xs">
          <JsonTree data={part.output} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
});
