import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useTRPC } from "../../lib/trpc";
import { providerLabel, sortProviders } from "../../lib/providers";
import { ProviderDot } from "../common/ProviderDot";
import { openSettings, useProviderPings } from "../../lib/hooks";
import { Loader2 } from "lucide-react";

function SourcesLine() {
  const trpc = useTRPC();
  const { data: registered } = useQuery(trpc.provider.getRegisteredTypes.queryOptions());
  const pings = useProviderPings();
  const connected = pings.data?.filter(p => p.ok);
  if (!connected || !registered) {
    const failed = pings.isError;
    return (
      <p role="status" className="mt-3 flex min-h-[18px] items-center justify-center gap-1.5 text-[13px]/[18px] text-muted-foreground">
        {failed ? (
          <>
            Could not check data sources.
            <button type="button" onClick={() => pings.refetch()} className="text-primary underline-offset-4 hover:underline">Retry</button>
          </>
        ) : (
          <>
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Checking data sources…
          </>
        )}
      </p>
    );
  }
  const on = new Set(connected.map((p) => p.type));
  return (
    <>
    <ul className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-[13px]/[18px] text-ink-2" aria-label="Data sources">
      {sortProviders(registered).map((p) =>
        <li key={p.type} className={cn("flex items-center gap-1.5", !on.has(p.type) && "text-muted-foreground")}>
          {on.has(p.type) ? (
            <ProviderDot provider={p.type} />
          ) : (
            <span aria-hidden="true" className="size-2 rounded-full border border-muted-foreground/60" />
          )}
          {providerLabel(p.type, p.label)} {on.has(p.type) ? "connected" : pings.pending.includes(p.type) ? "checking" : "not connected"}
        </li>
      )}
    </ul>
    {connected.length === 0 && !pings.pending.length && (
      <p className="mt-2 text-center text-[13px]/[18px]">
        <a href="/settings" onClick={(e) => { e.preventDefault(); openSettings(); }} className="text-primary underline-offset-4 hover:underline">Connect a source</a>
        {!!pings.data?.length && <button type="button" className="ml-3 text-primary hover:underline" onClick={() => void pings.refetch()}>Retry</button>}
      </p>
    )}
    </>
  );
}

export function NewInvestigation({ composer }: { composer: ReactNode }) {
  // Fixed top padding on phones: a height-based one shrinks when the keyboard opens and moves the input.
  return (
    <div className="mx-auto w-full max-w-[712px] px-4 pt-20 pb-16 sm:px-6 sm:pt-[10vh] lg:pt-[14vh]">
      <h1 className="text-center text-2xl font-semibold tracking-tight text-balance">What are you investigating?</h1>
      <SourcesLine />
      <div className="mt-8">{composer}</div>
      <p className="mt-6 text-center text-xs text-muted-foreground">Answers can be wrong.<br />Check the queries before you share a finding.</p>
    </div>
  );
}
