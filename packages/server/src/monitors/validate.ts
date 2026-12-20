import { substituteWindow, unixNow } from "@tracer-sh/shared";
import type { ProviderRegistry } from "../providers/registry.js";
import { CONFIG } from "../config.js";
import { providerRead } from "../tools/tool-gate.js";
import { withTimeout } from "../lib/with-timeout.js";
import { requireTimeRangePlaceholders } from "../tools/query-validation.js";
import { toChartRows } from "../providers/posthog/posthog-formatter.js";
import { evaluateGroups, extractGroups, isNoData, parseCondition, type Condition, type Group } from "./condition.js";
import { ingestLagSeconds, openWindow } from "./window.js";

export const MONITOR_PROVIDERS = ["newrelic", "posthog"] as const;
export type MonitorProvider = (typeof MONITOR_PROVIDERS)[number];

const PROVIDER_LABELS: Record<MonitorProvider, string> = { newrelic: "New Relic", posthog: "PostHog" };
const CHART_VALIDATION_SECONDS = 86_400;

export interface MonitorDraft {
  provider: string;
  query: string;
  chartQuery?: string | null;
  condition: string;
  frequencySeconds: number;
}

export function normalizeDraft<T extends MonitorDraft>(draft: T): T & { chartQuery: string | null } {
  return {
    ...draft,
    chartQuery: draft.provider === "posthog" ? draft.chartQuery ?? null : null,
    frequencySeconds: Math.round(draft.frequencySeconds),
  };
}

interface ValidationResult {
  condition: Condition;
  sampleValue: number;
  groups: Group[];
  wouldTrigger: boolean;
}

const BANNED_CLAUSES: Array<[RegExp, string]> = [
  [/\bTIMESERIES\b/i, "TIMESERIES"],
  [/\bCOMPARE\s+WITH\b/i, "COMPARE WITH"],
];

type QueryProvider = { executeRawQuery(query: string, signal?: AbortSignal): Promise<unknown> };

export async function monitorQuery(provider: QueryProvider, query: string, label: string) {
  const controller = new AbortController();
  try {
    const read = providerRead(provider, controller.signal, () => provider.executeRawQuery(query, controller.signal));
    return await withTimeout(read, CONFIG.monitorQueryTimeoutMs, label);
  } catch (error) {
    controller.abort();
    throw error;
  }
}

async function validateChartQuery(
  provider: QueryProvider,
  chartQuery: string,
  end: number,
): Promise<string | null> {
  let rows: unknown;
  try {
    rows = await monitorQuery(provider, substituteWindow("posthog", chartQuery, end - CHART_VALIDATION_SECONDS, end), "monitor chart validation");
  } catch (err) {
    return `chartQuery failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  // Fewer than two rows cannot be recognized as a timeseries, so only larger results are shape-checked.
  if (Array.isArray(rows) && rows.length >= 2 && !("beginTimeSeconds" in (toChartRows(rows)[0] ?? {}))) {
    return "chartQuery must return a time bucket column (toStartOfInterval(timestamp, INTERVAL ...) AS bucket), numeric counts, and at most one group column.";
  }
  return null;
}

/** The rules a draft must meet before any query runs. */
export function checkDraft(draft: MonitorDraft): { condition: Condition } | { error: string } {
  if (!(MONITOR_PROVIDERS as readonly string[]).includes(draft.provider)) {
    return { error: `Unsupported monitor provider "${draft.provider}". Use one of: ${MONITOR_PROVIDERS.join(", ")}.` };
  }
  const providerName = draft.provider as MonitorProvider;
  const placeholderError = requireTimeRangePlaceholders(draft.query);
  if (placeholderError) return placeholderError;
  if (providerName === "newrelic") {
    for (const [re, label] of BANNED_CLAUSES) {
      if (re.test(draft.query)) return { error: `Query must not use ${label}; it must return one count per group.` };
    }
  } else {
    if (!draft.chartQuery) return { error: "PostHog monitors need a chartQuery: a HogQL timeseries of the same metric." };
    if (requireTimeRangePlaceholders(draft.chartQuery)) {
      return { error: "chartQuery must contain {{SINCE}} and {{UNTIL}}: timestamp >= toDateTime({{SINCE}}) AND timestamp < toDateTime({{UNTIL}})." };
    }
  }
  const condition = parseCondition(draft.condition);
  if (!condition) {
    return { error: `Invalid condition "${draft.condition}". Use an operator (> >= < <= == !=) and a number, e.g. "> 0".` };
  }
  if (!Number.isFinite(draft.frequencySeconds) || draft.frequencySeconds < CONFIG.monitorMinFrequencySeconds) {
    return { error: `Frequency must be at least ${CONFIG.monitorMinFrequencySeconds} seconds.` };
  }
  return { condition };
}

/** Runs the query over the window a real check would use, and tells what the condition makes of it. */
async function sampleDraft(providers: ProviderRegistry, draft: MonitorDraft, condition: Condition): Promise<ValidationResult | { error: string }> {
  const providerName = draft.provider as MonitorProvider;
  await providers.whenLoaded(providerName);
  const provider = providers.getProvider(providerName);
  if (!provider?.connected) return { error: `${PROVIDER_LABELS[providerName]} is not connected.` };

  const { start, end } = openWindow(null, draft.frequencySeconds, unixNow(), ingestLagSeconds(draft.query))!;
  let result: unknown;
  try {
    result = await monitorQuery(provider, substituteWindow(providerName, draft.query, start, end), "monitor validation");
  } catch (err) {
    return { error: `Query failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (providerName === "posthog" && draft.chartQuery) {
    const chartError = await validateChartQuery(provider, draft.chartQuery, end);
    if (chartError) return { error: chartError };
  }
  const groups = extractGroups(result, providerName);
  const evaluation = evaluateGroups(condition, groups);
  const wouldTrigger = !isNoData(result, groups) && evaluation.fires;
  return { condition, sampleValue: evaluation.value, groups: wouldTrigger && evaluation.groups.length > 0 ? evaluation.groups : groups, wouldTrigger };
}

export async function validateMonitor(providers: ProviderRegistry, draft: MonitorDraft): Promise<ValidationResult | { error: string }> {
  const checked = checkDraft(draft);
  return "error" in checked ? checked : sampleDraft(providers, draft, checked.condition);
}
