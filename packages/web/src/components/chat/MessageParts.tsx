import { useQuery } from "@tanstack/react-query";
import React from "react";
import { AttachmentSession, fileId } from "../../lib/attachments";
import { useTRPC } from "../../lib/trpc";
import type { UIMessage } from "ai";
import { Download, FileText } from "lucide-react";
import { findAnalysisMarker } from "@tracer-sh/shared";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn, isInlineFileUrl } from "@/lib/utils";
import { Markdown } from "../../lib/markdown";
import type { AskState } from "../../lib/ask-card";
import { AskCard } from "./AskCard";
import { SummaryRegistry } from "./SummaryTabs";
import { FindingCard } from "./FindingCard";
import { ReasoningBlock } from "./ReasoningBlock";
import { ActivityGroup } from "./ActivityGroup";
import { activityStatus } from "./activity";
import { OtherToolPart, ProviderStep, ResultCard, isAskPart, isHiddenPart, isProviderTool, stepResults, type ToolPart } from "./ToolParts";
import { chartSources, latestCard, matchSources } from "../../lib/finding-card";
import { ANSWER_PROSE, ANSWER_PROSE_COMPACT } from "./prose";

type Part = UIMessage["parts"][number];
type FilePartLike = { type: "file"; mediaType?: string; url: string; filename?: string; thumbnail?: string };

export function FileAttachment({ part, className }: { part: FilePartLike; className?: string }) {
  const trpc = useTRPC();
  const [open, setOpen] = React.useState(false);
  const isImage = part.mediaType?.startsWith("image/");
  const label = part.filename ?? part.mediaType ?? "attachment";
  const sessionId = React.useContext(AttachmentSession);
  const id = fileId(part.url);
  const original = useQuery(trpc.sessions.attachment.queryOptions({ sessionId, id }, { enabled: !!sessionId && !!id && open, gcTime: 0 }));
  const inline = isInlineFileUrl(part.url) ? part.url : undefined;
  const preview = inline ?? (part.thumbnail?.startsWith("data:image/jpeg;base64,") ? part.thumbnail : undefined);
  const url = inline ?? (original.data?.startsWith("data:") ? original.data : undefined);
  if (!inline && !(id && sessionId)) return <span className={cn("text-sm text-muted-foreground", className)}>{label}</span>;
  return (
    <>
      {isImage && preview ? (
        <button type="button" onClick={() => setOpen(true)} className={cn("block cursor-zoom-in rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50", className)} aria-label={`Open ${label}`}>
          <img src={preview} alt={label} className="max-h-64 max-w-full rounded-md border" />
        </button>
      ) : (
        <Button variant="outline" size="sm" className={cn("max-w-full", className)} onClick={() => setOpen(true)}>
          <FileText />
          <span className="truncate">{label}</span>
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex h-[85svh] max-w-[min(64rem,calc(100%-2rem))] flex-col gap-3 sm:max-w-[min(64rem,calc(100%-2rem))]">
          <DialogHeader className="flex-row items-center gap-3 pr-8">
            <DialogTitle className="min-w-0 flex-1 truncate">{label}</DialogTitle>
            <DialogDescription className="sr-only">Attachment preview</DialogDescription>
            {url && <Button variant="outline" size="sm" asChild>
              <a href={url} download={part.filename ?? "attachment"}>
                <Download />
                Download
              </a>
            </Button>}
          </DialogHeader>
          <div className="flex min-h-0 flex-1 items-center justify-center">
            {!url ? <p role="status">{original.isLoading ? "Loading attachment…" : "Couldn't load the attachment"}</p> : isImage ? (
              <img src={url} alt={label} className="max-h-full max-w-full object-contain" />
            ) : (
              <iframe src={url} sandbox={/^data:application\/pdf[;,]/i.test(url) ? undefined : ""} title={label} className="size-full rounded-md border bg-card" />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function AnswerText({ text, isAnimating, compact }: { text: string; isAnimating: boolean; compact: boolean }) {
  if (!text.trim()) return null;
  return <Markdown text={text} isAnimating={isAnimating} className={compact ? ANSWER_PROSE_COMPACT : ANSWER_PROSE} />;
}

const CLOSED: AskState = { status: "closed" };

// The AI SDK hands the first render of a reply its live message and later mutates its tool parts in place. A copy keeps
// the state this render saw, so a memoized tool view does not mistake the mutated part for an unchanged one.
const snapshot = (part: Part) => ({ ...part }) as ToolPart;

interface Props {
  parts: UIMessage["parts"];
  isAnimating: boolean;
  compact?: boolean;
  /** State of the reply's question card; it depends on the messages after the reply, so the thread passes it in. */
  ask?: AskState;
  onAsk?: (label: string) => void;
}

const sameAsk = (a?: AskState, b?: AskState) => a?.status === b?.status && (a as { chosen?: number | null } | undefined)?.chosen === (b as { chosen?: number | null } | undefined)?.chosen;

interface Entry {
  key: string;
  node: React.ReactNode;
  /** A step joins the run of steps around it in one list; text, files and the card stand on their own. */
  step?: boolean;
}

// A group is keyed by its first part and only ever grows at its end, so a part that arrives later never changes what rendered before it.
function flow(entries: Entry[]): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let group: Entry[] = [];
  const flush = () => {
    if (group.length) out.push(<ol key={`g${group[0].key}`} className="space-y-3">{group.map((e) => e.node)}</ol>);
    group = [];
  };
  for (const entry of entries) {
    if (entry.step) group.push(entry);
    else {
      flush();
      out.push(entry.node);
    }
  }
  flush();
  return out;
}

/** One reply, rendered in the order its parts arrive: text, steps and the card each stay where they appeared. */
export const MessageParts = React.memo(
  function MessageParts({ parts, isAnimating, compact = false, ask = CLOSED, onAsk }: Props) {
    const register = React.useContext(SummaryRegistry);
    if (parts.length === 0 && !isAnimating) {
      return <p className="text-sm text-muted-foreground">Interrupted before a reply.</p>;
    }

    const marker = findAnalysisMarker(parts);
    const cardIdx = parts.findIndex((p) => p.type === "tool-report_finding");
    const asked = parts.findLast((p) => isAskPart(p.type)) as ToolPart | undefined;
    const live = latestCard(parts, isAnimating);
    const stepParts = parts.filter((p) => isProviderTool(p.type)) as ToolPart[];
    // Sources show once the card has finished streaming, so the list does not grow while the card does.
    const streamingCard = parts.some((p) => p.type === "tool-report_finding" && (p as ToolPart).state === "input-streaming");
    const titles = live ? [...live.explanation.map(e => e.source), live.trend ?? ""].map(t => t.trim()) : [];
    const matches = matchSources(titles, stepParts, live?.citedCalls);
    const sources = new Map(titles.map((t, i) => [t.toLowerCase(), matches[i]]));
    const lookup = (title: string) => sources.get(title.toLowerCase());
    const rowsOfSource = (title: string) => {
      const part = lookup(title);
      if (!part) return;
      const reads = stepResults(part);
      if (reads.length !== 1) return;
      const data = reads[0].data;
      return Array.isArray(data) && data.every((r) => r !== null && typeof r === "object") ? (data as Record<string, unknown>[]) : undefined;
    };

    const evidence = new Set<ToolPart>();
    let trend: ToolPart | undefined;
    if (live && !streamingCard) {
      for (const source of chartSources(live, rowsOfSource)) {
        const part = lookup(source);
        const rows = rowsOfSource(source);
        if (!part || !rows) continue;
        if (!trend && typeof rows[0]?.beginTimeSeconds === "number") trend = part;
        else evidence.add(part);
      }
    }

    const activity: React.ReactNode[] = [];
    // Text that a later step or the card follows is the agent thinking aloud, so it joins the activity.
    const lastVisible = parts.findLastIndex((p) => p.type !== "text" && !isHiddenPart(p as ToolPart) && !isAskPart(p.type));
    const before: Entry[] = [];
    const inside: Entry[] = [];
    let target = before;
    const text = (key: string, value: string) => ({ key, node: <AnswerText key={key} text={value} isAnimating={isAnimating} compact={compact} /> });
    parts.forEach((part, i) => {
      const key = `${i}`;
      if (marker && i === marker.partIdx) {
        target = inside;
        if (marker.kind !== "card") return;
      }
      if (i === cardIdx && live) {
        target.push({           key, node: (
          <FindingCard key={key} card={live} compact={compact}>
            {trend && <ResultCard part={trend} inline />}
          </FindingCard>
        )         });
        if (evidence.size) target.push({           key: key + "-sources", node: (
          <section key="sources" aria-label="Evidence" className="space-y-3">
            {Array.from(evidence, part => <ResultCard key={part.toolCallId} part={part} />)}
          </section>
        )         });
        return;
      }
      if (part === trend || evidence.has(part as ToolPart) || isHiddenPart(part as ToolPart) || isAskPart(part.type)) return;
      // The card is the answer: text a model streams after it is not shown.
      if (cardIdx >= 0 && i > cardIdx && (part.type === "text" || part.type === "reasoning")) return;
      if (part.type === "text") {
        if (i < lastVisible && part.text.trim()) activity.push(<li key={key}><Markdown text={part.text} isAnimating={false} className="max-w-[68ch] text-sm leading-relaxed text-ink-2" /></li>);
        else target.push(text(key, part.text));
      } else if (part.type === "reasoning") activity.push(<li key={key}><ReasoningBlock content={part.text} isAnimating={isAnimating} /></li>);
      else if (part.type === "file") target.push({ key, node: <FileAttachment key={key} part={part as FilePartLike} /> });
      else if (isProviderTool(part.type)) activity.push(<ProviderStep key={key} part={snapshot(part)} isAnimating={isAnimating} />);
      else if (part.type.startsWith("tool-")) target.push({ key, step: true, node: <li key={key} className="empty:hidden"><OtherToolPart part={snapshot(part)} isAnimating={isAnimating} /></li> });
    });

    return (
      <div className={cn("space-y-4", compact && "space-y-3")}>
        {activity.length > 0 && <ActivityGroup status={activityStatus(parts, isAnimating)}>{activity}</ActivityGroup>}
        {flow(before)}
        {inside.length > 0 && (
          <section
            ref={register}
            key="analysis"
            aria-label="Analysis"
            data-summary={live ? true : undefined}
            className={cn(
              "space-y-4 rounded-lg border border-primary/20 bg-primary-tint px-5 py-4",
              compact ? "space-y-3 px-4 py-3" : "max-sm:-mx-4 max-sm:rounded-none max-sm:border-x-0 max-sm:px-4",
            )}
          >
            {flow(inside)}
          </section>
        )}
        {asked && <AskCard input={asked.input} state={isAnimating ? CLOSED : ask} onPick={onAsk} compact={compact} />}
      </div>
    );
  },
  (prev, next) => {
    if (prev.isAnimating || next.isAnimating) return false;
    if (prev.compact !== next.compact) return false;
    if (!sameAsk(prev.ask, next.ask) || prev.onAsk !== next.onAsk) return false;
    if (prev.parts === next.parts) return true;
    // A tool part changing state keeps the array length but swaps the part object.
    if (prev.parts.length !== next.parts.length) return false;
    return prev.parts.every((p, i) => p === next.parts[i]);
  },
);
