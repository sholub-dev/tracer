import { memo, type ReactNode } from "react";
import { Check, Loader2 } from "lucide-react";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { FoldTrigger } from "../common/FoldTrigger";
import type { ActivityStatus } from "./activity";

/** Keep live progress visible. A manual collapse survives updates to this reply. */
export const ActivityGroup = memo(function ActivityGroup({ status, children }: { status: ActivityStatus; children: ReactNode }) {
  return (
    <Collapsible defaultOpen>
      <FoldTrigger
        chevronEnd
        chevronClassName="text-muted-foreground"
        className="-ml-1.5 flex max-w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[13px]/[18px] text-muted-foreground transition-colors hover:text-foreground"
      >
        {status.running ? <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" /> : <Check className="size-3.5 shrink-0" aria-hidden="true" />}
        <span className="flex min-w-0 flex-col items-start sm:flex-row sm:items-baseline sm:gap-2">
          <span key={status.label} className={cn("min-w-0 truncate animate-in fade-in duration-200", status.running && "text-ink-2")}>{status.label}</span>
          {status.effort && <span className="shrink-0 text-xs text-muted-foreground/80 tabular-nums">{status.effort}</span>}
        </span>
      </FoldTrigger>
      <CollapsibleContent className="mt-2 border-l pl-2 sm:ml-2 sm:pl-4">
        <ol className="space-y-3">{children}</ol>
      </CollapsibleContent>
    </Collapsible>
  );
});
