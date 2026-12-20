import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { FoldTrigger } from "../common/FoldTrigger";

type Issue = Record<string, unknown>;

const text = (value: unknown): string => {
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(", ");
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
};

function IssueRow({ issue }: { issue: Issue }) {
  const title = text(issue.title) || text(issue.conditionName) || text(issue.issueId) || "Untitled issue";
  const state = text(issue.state);
  const priority = text(issue.priority);
  const details = [
    ["Condition", text(issue.conditionName) !== title && text(issue.conditionName)],
    ["Created", text(issue.createdAt)],
    ["Activated", text(issue.activatedAt)],
    ["Acknowledged", text(issue.acknowledgedAt)],
    ["Acknowledged by", text(issue.acknowledgedBy)],
    ["Closed", text(issue.closedAt)],
    ["Issue ID", text(issue.issueId)],
    ["Incident IDs", text(issue.incidentIds)],
  ].filter(([, value]) => value);
  return (
    <Collapsible className="px-3 py-2.5">
      <FoldTrigger disabled={!details.length} chevronEnd chevronClassName="text-muted-foreground"
        className="flex w-full items-center gap-2 rounded-sm text-left">
        <span className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            {state && <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-ink-2 capitalize">{state.toLowerCase()}</span>}
            {priority && <span className={cn("font-medium capitalize", priority === "CRITICAL" && "text-destructive")}>{priority.toLowerCase()}</span>}
          </span>
          <span className="block font-medium">{title}</span>
          {text(issue.entityNames) && <span className="block text-xs text-muted-foreground">{text(issue.entityNames)}</span>}
        </span>
      </FoldTrigger>
      <CollapsibleContent>
        <dl className="mt-2 space-y-1 border-t pt-2 text-xs">
          {details.map(([label, value]) => (
            <div key={String(label)} className="flex flex-wrap gap-x-2">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="[overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The window describes the lookup, not when an individual issue opened. */
export function AlertIssues({ issues, hours, truncated, entityName }: { entityName?: string; issues: Issue[]; hours?: number; truncated: boolean }) {
  return (
    <section aria-label="Alert results" className="overflow-hidden rounded-lg border bg-card text-[13px]/5">
      <div className="flex flex-wrap items-center gap-x-2 bg-secondary px-3 py-2">
        <span className="font-medium">{issues.length} {issues.length === 1 ? "issue" : "issues"} {entityName ? "naming " + entityName : "returned"}</span>
        {hours != null && <span className="text-muted-foreground">· Last {hours} {hours === 1 ? "hour" : "hours"}</span>}
        {truncated && <span className="font-medium text-warning">More issues were available.</span>}
      </div>
      {issues.length > 0 && <div className="max-h-[440px] divide-y overflow-auto">
        {issues.map((issue, i) => <IssueRow key={i} issue={issue} />)}
      </div>}
    </section>
  );
}
