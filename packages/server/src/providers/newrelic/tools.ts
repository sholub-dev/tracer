import { diagnosticRead } from "../../tools/diagnostic-reads.js";
/**
 * New Relic tool factories: the execute_nrql tool, the issue tools and the direct-mode kit.
 */

import { z } from "zod";
import { tool, type Tool } from "ai";
import type { NewRelicProvider } from "./newrelic.provider.js";
import type { AiIssue } from "./nerdgraph.client.js";
import { mislabeledTransactionCount, formatTimestamps, type ChatToolMemoryContext } from "@tracer-sh/shared";
import type { ProviderQuery } from "../../agents/chat/query-records.js";
import type { Db } from "../../db/driver.js";
import { getTimezone } from "../../lib/current-context.js";
import { toolModelOutput, buildDirectTools, queryTool, type DirectTools } from "../../tools/provider-tool-helpers.js";
import { withFixHint } from "./nrql-errors.js";
import { movement } from "./movement.js";
import { formatNrqlCsv, parseFacetNames, stripStrings } from "./nrql-formatter.js";
import { directModeSystemPrompt } from "./prompts.js";

export function withTimezone(query: string, timezone: string): string {
  return /\bWITH\s+TIMEZONE\b/i.test(query) || /^\s*SHOW\b/i.test(query) ? query : `${query.trim().replace(/;$/, "")} WITH TIMEZONE '${timezone}'`;
}

function lacksSince(query: string): boolean {
  const q = stripStrings(query) ?? "";
  return !/\bSINCE\b/i.test(q) && !/^\s*SHOW\b/i.test(q) && !/\bkeyset\s*\(/i.test(q);
}

// NRQL takes its clauses in any order, so a WHERE can follow FACET and a SELECT can follow FROM.
const CLAUSE = /\b(SELECT|WHERE|FACET|TIMESERIES|LIMIT|ORDER\s+BY|COMPARE\s+WITH|SLIDE\s+BY|SINCE|UNTIL|WITH\s+TIMEZONE)\b/gi;
const DROPPED = /^(?:SELECT|FACET|TIMESERIES|LIMIT|ORDER|COMPARE|SLIDE)/i;

/** Same-length mask: string contents become filler so indices map back to the original text. */
function maskStrings(query: string): string {
  return query.replace(/'(?:[^'\\]|\\.|'')*'/g, (m) => `'${"_".repeat(m.length - 2)}'`);
}

/** Count query for a FACET query: keeps FROM, WHERE, SINCE, UNTIL and WITH TIMEZONE. Null when there is no top-level FACET or no FROM. */
export function facetProbeQuery(query: string): string | null {
  const masked = maskStrings(query);
  const from = masked.search(/\bFROM\b/i);
  if (from < 0) return null;
  const marks = [...masked.matchAll(CLAUSE)].filter((m) => {
    const before = masked.slice(0, m.index);
    return m.index > from && before.split("(").length === before.split(")").length;
  });
  if (!marks.some((m) => /^FACET/i.test(m[0]))) return null;
  const cuts = [from, ...marks.map((m) => m.index), query.length];
  const parts = cuts.slice(0, -1).map((start, i) => ({ start, text: query.slice(start, cuts[i + 1]).trim() }));
  const kept = parts.filter((p) => p.start === from || !DROPPED.test(p.text));
  return `SELECT count(*) ${kept.map((p) => p.text).join(" ")}`;
}

async function emptyFacetNote(provider: NewRelicProvider, sent: string, signal?: AbortSignal): Promise<string> {
  const probe = facetProbeQuery(sent);
  if (!probe || signal?.aborted) return "";
  try {
    const { rows } = await provider.executeNrql(probe, signal);
    const n = Object.values(rows[0] ?? {}).find((v) => typeof v === "number") as number | undefined;
    if (n === undefined) return "";
    return n > 0
      ? `No results, but ${n} rows match the FROM and WHERE clauses in this window: none of them has ${parseFacetNames(sent).join(", ")}. FACET on an attribute the rows lack returns nothing; check the names with keyset().`
      : "No row matches the FROM and WHERE clauses in this window.";
  } catch {
    return "";
  }
}

function localTime(ms: number | null | undefined, timeZone: string): string | null {
  return typeof ms === "number" ? new Date(ms).toLocaleString("sv-SE", { timeZone, timeZoneName: "short" }) : null;
}

function buildExecuteNrqlTool(
  provider: NewRelicProvider,
  collectedQueries: ProviderQuery[],
  db?: Db, zone?: string,
) {
  const ran = new Set<string>();
  return diagnosticRead(queryTool({
    description: "Query New Relic. Defaults without LIMIT are 10 facets or 100 raw events. Use LIMIT n or LIMIT MAX for more, within provider limits. Without SINCE the default is one hour. Exact appName filters separate environments. Paired FACET comparisons show changes by group. For latency, duration, databaseDuration and externalDuration can cover different populations and overlap. Compare components within the affected operation and check sample counts.",
    queryDescription: "The NRQL query to execute. Alias aggregate values with AS '<plain name>'. For Transaction use count(*) AS 'Requests' and filter(count(*), WHERE error IS TRUE) AS 'Errors'. Put grouped fields ONLY in FACET, never also in SELECT. Example: SELECT count(*) AS 'Failures' FROM Transaction WHERE error IS TRUE FACET request.uri, httpResponseCode, userAgentName LIMIT MAX",
    collectedQueries,
    errorMessage: (err, query) => withFixHint(err instanceof Error ? err.message : String(err), query),
    run: async (query, signal) => {
      const timezone = zone ?? await getTimezone(db);
      if (mislabeledTransactionCount(query))
        throw new Error("The column labelled as errors counts all transactions. Count requests and filtered errors separately. A WHERE inside percentage() only filters that percentage.");
      const sent = withTimezone(query, timezone);
      const { rows, futureRemoved, window, messages } = await provider.executeNrql(sent, signal);
      const key = query.trim().replace(/\s+/g, " ");
      const repeated = ran.has(key);
      ran.add(key);

      const now = Date.now() / 1000;
      const formatted = (formatTimestamps(rows, timezone) as Record<string, unknown>[]).map((r, i) => {
        const end = rows[i].endTimeSeconds;
        return typeof end === "number" && end > now && r.beginTimeSeconds != null ? { ...r, beginTimeSeconds: `${r.beginTimeSeconds} (partial)` } : r;
      });
      const emptyByFuture = rows.length === 0 && futureRemoved > 0;
      const csv = emptyByFuture
        ? `No results: all ${futureRemoved} rows start after now and were removed. The window ends in the future.`
        : formatNrqlCsv(formatted, query);
      const notes = [
        window ? `Window: ${localTime(window.begin, timezone)} to ${localTime(window.end, timezone)}` : lacksSince(query) ? "No SINCE: NRQL used the last 60 minutes." : "",
        window && window.end >= Date.now() ? "This window is still open. Its latest rows and counts are provisional." : "",
        rows.length === 0 && !emptyByFuture ? await emptyFacetNote(provider, sent, signal) : "",
        aliasNote(query),
        repeated ? "You ran this exact query earlier in this reply; the result is above." : "",
      ].filter(Boolean);
      return { rows, executedQuery: sent, coverage: messages.map(m => `New Relic: ${m}`).join(" "), ...(window && { window }), analysis: [...(/\bCOMPARE WITH\b/i.test(query) ? [movement(rows)] : []), csv, ...notes].filter(Boolean).join("\n") };
    },
  }), "nrql");
}

const AGGREGATE = /\b[a-z]+\s*\(/i;

/** A note for a query whose aggregates carry no AS alias, since a person reads the column names. */
export function aliasNote(query: string): string {
  const select = query.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i)?.[1] ?? "";
  return AGGREGATE.test(select) && !/\bAS\s+\S/i.test(select) ? "Note: no AS aliases. A person reads these column names; alias every value in the next queries." : "";
}

const ISSUE_LOOKBACK_HOURS = 6;
const ISSUE_ID_LOOKBACK_HOURS = 30 * 24;
const ISSUE_STATES = ["CREATED", "ACTIVATED", "DEACTIVATED", "CLOSED"] as const;

function timeFields(i: AiIssue, timezone: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["createdAt", "activatedAt", "closedAt", "acknowledgedAt"] as const) {
    const t = localTime(i[key], timezone);
    if (t) out[key] = t;
  }
  return out;
}

function buildListIssuesTool(provider: NewRelicProvider, db?: Db, zone?: string) {
  return tool({
    description: "Read current New Relic issue states, conditions, priority, entities, times and incident IDs. This account-wide lookup can be slow. Narrow by issue or condition ID when available. entityName filters the returned page locally. Use transaction metrics for service health. Cite matching issue rows for current state. Opening events alone cannot establish current state.",
    inputSchema: z.object({
      title: z.string().trim().min(1).describe("Unique, concise title for this lookup. Cite this title in the answer."),
      entityName: z.string().trim().min(1).optional().describe("Exact entity name, including environment. Only issues listing this entity will be returned. A missing match cannot rule out alerts."),
      states: z.array(z.enum(ISSUE_STATES)).optional().describe("Keep only these states. Omit for all states."),
      issueIds: z.array(z.string()).optional().describe("Only these issue ids"),
      policyIds: z.array(z.number()).optional().describe("Only issues of these alert policy ids"),
      conditionIds: z.array(z.number()).optional().describe("Only issues of these alert condition ids"),
      pages: z.number().int().positive().optional().describe("Provider pages to fetch, default 10. Increase or use the returned continuation with the same filters."),
      continuation: z.object({ cursor: z.string(), begin: z.number(), end: z.number() }).optional().describe("Continue in the original window. Copy exactly from the previous result."),
      sinceHours: z.number().positive().optional().describe(`How far back to look, in hours. Default ${ISSUE_LOOKBACK_HOURS}, or ${ISSUE_ID_LOOKBACK_HOURS} when issueIds is given.`),
    }),
    execute: async ({ states, issueIds, policyIds, conditionIds, sinceHours, entityName, pages, continuation }, { abortSignal }) => {
      try {
        const timezone = zone ?? await getTimezone(db);
        const filter = {
          ...(issueIds?.length ? { ids: issueIds } : {}),
          ...(states?.length ? { states } : {}),
          ...(policyIds?.length ? { policyIds } : {}),
          ...(conditionIds?.length ? { conditionIds } : {}),
        };
        const now = Date.now();
        const hours = sinceHours ?? (issueIds?.length ? ISSUE_ID_LOOKBACK_HOURS : ISSUE_LOOKBACK_HOURS);
        const begin = continuation?.begin ?? now - hours * 3_600_000;
        const end = continuation?.end ?? now;
        const { issues, truncated, nextCursor } = await provider.aiIssuesPage(filter, begin, end, abortSignal, pages, continuation?.cursor);
        const open = (i: AiIssue) => (i.state === "ACTIVATED" || i.state === "CREATED" ? 0 : 1);
        const matches = entityName ? issues.filter(issue => issue.entityNames?.includes(entityName)) : [...issues];
        const sorted = matches.sort((a, b) => open(a) - open(b) || (b.activatedAt ?? b.createdAt ?? 0) - (a.activatedAt ?? a.createdAt ?? 0));
        return {
          issues: sorted.map((i) => {
            const titles = [...new Set(i.title ?? [])];
            const conditions = [...new Set(i.conditionName ?? [])];
            return {
              issueId: i.issueId,
              state: i.state,
              title: titles.length > 1 ? titles : titles[0] ?? null,
              conditionName: conditions.length > 1 ? conditions : conditions[0] ?? null,
              incidentIds: i.incidentIds ?? [],
              ...(i.priority ? { priority: i.priority } : {}),
              ...(i.entityNames?.length ? { entityNames: i.entityNames } : {}),
              ...timeFields(i, timezone),
              ...(i.acknowledgedBy ? { acknowledgedBy: i.acknowledgedBy } : {}),
            };
          }),
          ...(entityName && { entityName }),
          sinceHours: (end - begin) / 3_600_000,
          ...(nextCursor && { continuation: { cursor: nextCursor, begin, end } }),
          ...(entityName && { fetched: issues.length }),
          ...(continuation && { continued: true }),
          truncated,
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    // The model reads a table under the result cap; the UI keeps the full rows.
    toModelOutput: ({ output }) => {
      if (!output || !("issues" in output) || !output.issues) return toolModelOutput(output);
      const table = output.issues.length ? formatNrqlCsv(output.issues) : output.entityName ? "No explicit entity matches in the returned page." : "No issues.";
      const notes = [output.entityName ? `Only explicit matches for ${output.entityName}. Issues without this entity label are excluded. Do not infer absence of alerts.` : "", output.continued ? `Original window ${output.sinceHours} hours. Open issues first, newest first.` : `Covers the last ${output.sinceHours} hours. Open issues first, newest first.`, output.truncated ? "More issues exist than were read: narrow the states, ids or sinceHours." : ""];
      const coverage = [
        output.continued && "Continuation page only.",
        output.fetched !== undefined && `Fetched ${output.fetched}, matched ${output.issues.length}.`,
        output.continuation && "More pages. Pass continuation " + JSON.stringify(output.continuation),
      ].filter(Boolean);
      return toolModelOutput({ ...output, analysis: [...coverage, table, ...notes].filter(Boolean).join("\n") });
    },
  });
}

export function buildNewRelicIssueTools(provider: NewRelicProvider, db?: Db, zone?: string): { list_nr_issues: Tool } {
  return { list_nr_issues: diagnosticRead(buildListIssuesTool(provider, db, zone)) };
}

// ── Tool factories ──

export function createNewRelicDirectTools(
  provider: NewRelicProvider,
  memoryContext?: ChatToolMemoryContext,
  db?: unknown, zone?: string,
): DirectTools {
  const collectedQueries: ProviderQuery[] = [];
  return buildDirectTools({
    providerType: "newrelic",
    tools: {
      execute_nrql: buildExecuteNrqlTool(provider, collectedQueries, db as Db | undefined, zone),
      list_nr_alert_conditions: diagnosticRead(queryTool({
        description: "Look up New Relic alert definitions, their NRQL and thresholds by condition name. Definitions alone do not establish a firing.",
        queryDescription: "All or part of the condition name",
        collectedQueries,
        run: async (name, signal) => {
          const rows = await provider.alertConditions(name, signal);
          return { rows, analysis: JSON.stringify(rows) };
        },
      })),
      ...buildNewRelicIssueTools(provider, db as Db | undefined, zone),
    },
    prompt: directModeSystemPrompt,
    collectedQueries,
    memoryContext,
    db,
  });
}
