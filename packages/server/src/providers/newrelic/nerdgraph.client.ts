import { fetchText } from "../../lib/fetch-retry.js";
import type { NerdGraphResponse } from "./types.js";

interface GraphqlOptions {
  optIn?: string;
  retry?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AiIssue {
  issueId: string;
  state: "CREATED" | "ACTIVATED" | "DEACTIVATED" | "CLOSED";
  title: string[] | null;
  incidentIds: string[] | null;
  conditionName: string[] | null;
  acknowledgedAt: number | null;
  acknowledgedBy: string | null;
  priority: string | null;
  entityNames: string[] | null;
  createdAt: number | null;
  activatedAt: number | null;
  closedAt: number | null;
}

export interface AiIssuesFilter {
  ids?: string[];
  states?: AiIssue["state"][];
  policyIds?: number[];
  conditionIds?: number[];
}

const AI_ISSUES_DEFAULT_PAGES = 10;
const NRQL_TIMEOUT_S = 60;
const NRQL_FETCH_TIMEOUT_MS = 65_000;
const NRQL_TIMEOUT_MESSAGE = "The query timed out: narrow the window, add a WHERE clause or aggregate";

export class NerdGraphClient {
  private readonly apiKey: string;
  private readonly accountId: string;

  constructor(apiKey: string, accountId: string) {
    this.apiKey = apiKey;
    this.accountId = accountId;
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>, { optIn, retry, timeoutMs = 35_000, signal }: GraphqlOptions = {}): Promise<T> {
    const response = await fetchText("https://api.newrelic.com/graphql", {
      method: "POST",
      // The key header must not follow a redirect to another host.
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        "API-Key": this.apiKey,
        ...(optIn ? { "nerd-graph-unsafe-experimental-opt-in": optIn } : {}),
      },
      body: JSON.stringify({ query, variables: { accountId: parseInt(this.accountId, 10), ...variables } }),
    }, { timeoutMs, retry });

    if (!response.ok) {
      const body = response.text.slice(0, 500);
      throw new Error(`NerdGraph request failed: ${response.status} ${response.statusText}${body ? `: ${body}` : ""}`);
    }

    const result = JSON.parse(response.text) as { errors?: { message: string }[] };

    if (result.errors?.length) {
      throw new Error(`NerdGraph error: ${result.errors.map((e) => e.message).join("; ")}`);
    }

    return result as T;
  }

  async query(nrql: string, options?: { retry?: boolean; signal?: AbortSignal }): Promise<NerdGraphResponse> {
    let res: NerdGraphResponse;
    try {
      res = await this.graphql<NerdGraphResponse>(`query($accountId: Int!, $nrql: Nrql!) {
        actor {
          account(id: $accountId) {
            nrql(query: $nrql, timeout: ${NRQL_TIMEOUT_S}) {
              results
              metadata { timeWindow { begin end } messages }
            }
          }
        }
      }`, { nrql }, { retry: options?.retry, timeoutMs: NRQL_FETCH_TIMEOUT_MS, signal: options?.signal });
    } catch (err) {
      // Quoted parts echo the query, so an attribute or a value such as 'timeout' or '504' is not a timeout.
      const message = (err instanceof Error ? err.message : String(err)).replace(/'[^']*'/g, "");
      throw /\btime(d)?[ -]?out\b|\b504\b/i.test(message) ? new Error(NRQL_TIMEOUT_MESSAGE) : err;
    }
    if (!res.data?.actor.account.nrql) throw new Error("New Relic returned no result for this query");
    return res;
  }

  /** Preserve every priority. A warning and a critical threshold can share a condition name. */
  async alertConditions(name: string, signal?: AbortSignal) {
    type Term = { priority: string; operator: string; threshold: number };
    type Search = {
      nextCursor: string | null;
      nrqlConditions: { __typename: string; name: string; nrql: { query: string }; terms: Term[] }[];
    };
    type Res = { data?: { actor: { account: { alerts: { nrqlConditionsSearch: Search | null } } } } };
    const res = await this.graphql<Res>(`query($accountId: Int!, $name: String!) {
      actor { account(id: $accountId) { alerts { nrqlConditionsSearch(searchCriteria: { nameLike: $name }) {
        nextCursor
        nrqlConditions { __typename name nrql { query } terms { priority operator threshold } }
      } } } }
    }`, { name }, { signal });
    const search = res.data?.actor.account.alerts.nrqlConditionsSearch;
    if (!search || search.nextCursor) throw new Error("Incomplete condition list. This tool does not support paging. Use a more specific condition name.");
    return search.nrqlConditions.map((c) => ({
      name: c.name, query: c.nrql.query, terms: c.terms, isStatic: c.__typename === "AlertsNrqlStaticCondition",
    }));
  }

  async aiIssues(filter: AiIssuesFilter, startMs: number, endMs: number): Promise<AiIssue[]> {
    return (await this.aiIssuesPage(filter, startMs, endMs, undefined, Infinity)).issues;
  }

  /** `truncated` is true when the page cap stopped the read before the last issue. */
  async aiIssuesPage(filter: AiIssuesFilter, startMs: number, endMs: number, signal?: AbortSignal, pages?: number, after?: string): Promise<{ issues: AiIssue[]; truncated: boolean; nextCursor?: string }> {
    const query = `query($accountId: Int!, $filter: AiIssuesFilterIssues, $tw: TimeWindowInput, $cursor: String) {
      actor {
        account(id: $accountId) {
          aiIssues {
            issues(filter: $filter, timeWindow: $tw, cursor: $cursor) {
              nextCursor
              issues { issueId state title incidentIds conditionName acknowledgedAt acknowledgedBy priority entityNames createdAt activatedAt closedAt }
            }
          }
        }
      }
    }`;
    type Page = { data?: { actor: { account: { aiIssues: { issues: { nextCursor: string | null; issues: AiIssue[] | null } } } } } };
    const issues: AiIssue[] = [];
    let cursor: string | null = after ?? null;
    const seen = new Set<string>();
    for (let page = 0; page < (pages ?? AI_ISSUES_DEFAULT_PAGES); page++) {
      if (signal?.aborted) throw signal.reason;
      if (cursor) seen.add(cursor);
      const res: Page = await this.graphql<Page>(query, { filter, tw: { startTime: startMs, endTime: endMs }, cursor }, { optIn: "AiIssues", signal });
      const result = res.data?.actor.account.aiIssues.issues;
      if (!result || !Array.isArray(result.issues)) throw new Error("Issue page unavailable");
      issues.push(...result.issues);
      cursor = result?.nextCursor ?? null;
      if (!cursor) break;
      if (seen.has(cursor)) throw new Error("Issue cursor did not advance. Coverage is incomplete.");
    }
    return { issues, truncated: !!cursor, ...(cursor && { nextCursor: cursor }) };
  }
}
