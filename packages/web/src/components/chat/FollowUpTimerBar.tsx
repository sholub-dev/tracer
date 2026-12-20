import { useQuery, useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Timer } from "lucide-react";
import { unixNow } from "@tracer-sh/shared";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTRPC, useRpc } from "../../lib/trpc";
import { formatTime } from "../../lib/format";

const countdown = (secs: number) => {
  const m = Math.floor(secs / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}:${String(secs % 60).padStart(2, "0")}`;
};

// One CSS animation from the width at mount to empty, so it stays smooth between the 1s text ticks.
export function ShrinkingBar({ fireAt, setAt }: { fireAt: number; setAt: number }) {
  const [style] = useState(() => {
    const left = Math.max(0, fireAt - unixNow());
    return { transform: `scaleX(${Math.min(1, left / Math.max(1, fireAt - setAt))})`, animationDuration: `${left}s` };
  });
  return <span data-timer-bar className="block h-full origin-left animate-shrink rounded-full bg-primary" style={style} />;
}

/** The session's pending follow-up timer, live. */
export function FollowUpTimerBar({ sessionId }: { sessionId: string }) {
  const trpc = useTRPC();
  const utils = useRpc();
  const cancel = useMutation(trpc.sessions.cancelChecks.mutationOptions({ onSuccess: () => utils.cache.invalidateQueries(utils.trpc.sessions.timer.queryFilter({ id: sessionId })) }));
  const { data: timer } = useQuery(trpc.sessions.timer.queryOptions({ id: sessionId }));
  const [now, setNow] = useState(unixNow);
  const left = timer?.fireAt ? Math.max(0, timer.fireAt - Math.max(now, timer.setAt)) : 0;
  const ticking = !!timer && left > 0;
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setNow(unixNow()), 1000);
    return () => clearInterval(id);
  }, [ticking]);
  if (!timer) return null;
  const skipped = timer.checks?.reduce((n, c) => n + c.missed, 0) ?? 0;
  const when = (t: number) => new Date(t * 1000).toLocaleString();
  const log = timer.checks?.length ? (
    <details className="mb-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer">Follow-up history{skipped ? ` · ${skipped} missed` : ""}</summary>
      <ul className="mt-1 max-h-32 space-y-1 overflow-auto">
        {timer.checks.map(({ scheduled, started, missed, interval }) => (
          <li key={scheduled}>
            {missed > 0 && <span>{missed} missed from {when(scheduled - (missed - Number(started == null)) * (interval ?? 0))}{interval ? ` every ${interval / 60} min` : ""}. </span>}
            {started != null && <>Due {when(scheduled)} · Started {when(started)}</>}
          </li>
        ))}
      </ul>
    </details>
  ) : null;
  if (!timer.fireAt) return log;
  return (<>{log}
    <div role="timer" aria-label={`Follow-up at ${formatTime(timer.fireAt)}: ${timer.note}`} className="flex items-center gap-3 pb-2.5 text-[13px]/[18px] text-ink-2">
      <Timer className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <Tooltip>
        <TooltipTrigger asChild>
          <span tabIndex={0} className="shrink-0 rounded-sm whitespace-nowrap outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            {left > 0 ? (
              <>
                Follow-up in <span className="font-medium text-foreground">{countdown(left)}</span>{" "}
                <span className="text-muted-foreground">({formatTime(timer.fireAt)})</span>
              </>
            ) : (
              "Follow-up due now"
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" align="start">{timer.note}</TooltipContent>
      </Tooltip>
      {timer.repeat && <button type="button" className="shrink-0 hover:underline" disabled={cancel.isPending} onClick={() => cancel.mutate({ id: sessionId })}>Cancel checks</button>}
      <span className="h-1 min-w-12 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        <ShrinkingBar key={timer.fireAt} fireAt={timer.fireAt} setAt={timer.setAt} />
      </span>
    </div>
    </>
  );
}
