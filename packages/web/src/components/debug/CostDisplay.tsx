import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { computeCost, formatCost } from "../../lib/models";

interface AgentCost {
  label: string;
  model: string | null;
  cost: number;
}

interface CostBreakdown {
  agents: AgentCost[];
  totalCost: number;
  totalCostWithoutCache: number;
  totalInput: number;
  totalOutput: number;
  totalCached: number;
}

/** Prices each agent's tokens at `atMs`, so a later price change never rewrites past costs. */
export function computeCostBreakdown(agents: Array<{ label: string; model: string | null; input: number; output: number; cached: number; cacheWrite: number; reasoning: number }>, atMs?: number): CostBreakdown {
  const costed: AgentCost[] = agents.map((a) => ({
    label: a.label,
    model: a.model,
    cost: computeCost(a.model, a.input, a.output, a.cached, a.cacheWrite, atMs),
  }));
  let totalInput = 0, totalOutput = 0, totalCached = 0;
  for (const a of agents) { totalInput += a.input; totalOutput += a.output; totalCached += a.cached; }
  return {
    agents: costed,
    totalCost: costed.reduce((sum, a) => sum + a.cost, 0),
    totalCostWithoutCache: agents.reduce((sum, a) => sum + computeCost(a.model, a.input, a.output, 0, 0, atMs), 0),
    totalInput,
    totalOutput,
    totalCached,
  };
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

export function costLabel(breakdown: CostBreakdown): string {
  const tokens = `${compact.format(breakdown.totalInput + breakdown.totalOutput)} tokens`;
  return breakdown.totalCost > 0 ? `${tokens} · ${formatCost(breakdown.totalCost)}` : tokens;
}

const phases: Record<string, string> = {
  setup: "Connecting", queue: "Tool queue", provider: "Data reads", model: "Investigation model", firstOutput: "Time to first output",
  review: "Review", utility: "Background models", retry: "Retry waits", save: "Saving", repair: "Answer completion", attempt: "Investigation attempts",
};
export function CostDisplay({ breakdown, timings }: { breakdown: CostBreakdown; timings?: Record<string, { count: number; ms: number }> }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="hidden h-7 shrink-0 rounded-md px-1.5 text-xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 sm:inline-flex sm:items-center"
        >
          {costLabel(breakdown)}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="block w-80">
        <p className="mb-3 text-sm font-semibold">Cost for this investigation</p>
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 text-[13px]/[18px]">
          {breakdown.agents.map((a, i) => (
            <div key={i} className="contents">
              <dt className="min-w-0 truncate text-ink-2">
                {a.label}
                {a.model && <span className="text-muted-foreground"> · {a.model}</span>}
              </dt>
              <dd className="text-right">{formatCost(a.cost)}</dd>
            </div>
          ))}
          <div className="contents font-semibold">
            <dt className="mt-1 border-t pt-2">Total</dt>
            <dd className="mt-1 border-t pt-2 text-right">{formatCost(breakdown.totalCost)}</dd>
          </div>
        </dl>
        <p className="mt-3 text-xs text-muted-foreground">
          {breakdown.totalInput.toLocaleString()} in · {breakdown.totalOutput.toLocaleString()} out
          {breakdown.totalCached > 0 && <> · {breakdown.totalCached.toLocaleString()} cached</>}
          {breakdown.totalCostWithoutCache > breakdown.totalCost && <> · saved {formatCost(breakdown.totalCostWithoutCache - breakdown.totalCost)}</>}
        </p>
        {timings && <details className="mt-3 border-t pt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">Local timings</summary>
          <p className="my-2">Time per operation since launch. Phases can overlap.</p>
          <dl className="grid grid-cols-[1fr_auto] gap-y-1 tabular-nums">
            {Object.entries(timings).map(([phase, t]) => (
              <div key={phase} className="contents">
                <dt>{phases[phase]} × {t.count}</dt>
                <dd className="text-right">{Math.round(t.ms / t.count).toLocaleString()} ms</dd>
              </div>
            ))}
          </dl>
        </details>}
      </PopoverContent>
    </Popover>
  );
}
