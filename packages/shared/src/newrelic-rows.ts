import { dropFlattenedResultCopies, isPlainObject } from "./query-utils.js";

const APDEX_KEYS = ["count", "f", "s", "score", "t"];

function isApdex(o: Record<string, unknown>): boolean {
  const keys = Object.keys(o);
  return keys.length === APDEX_KEYS.length && APDEX_KEYS.every((k) => k in o);
}

// NR's apdex object leads with count, but score is its value; a bucket with no transactions has no score.
function orderApdex(o: Record<string, unknown>): Record<string, unknown> {
  const { score, ...rest } = o;
  return { score: o.count === 0 ? null : score, ...rest };
}

/** The one place for New Relic result-shape rules, shared by the server and by saved results in the web. */
export function normalizeNewRelicRows<T extends Record<string, unknown>>(rows: T[]): T[] {
  const base = dropFlattenedResultCopies(rows);
  let changed = false;
  const out = base.map((row) => {
    let next: Record<string, unknown> | undefined;
    for (const [k, v] of Object.entries(row)) {
      if (!isPlainObject(v) || !isApdex(v)) continue;
      const ordered = orderApdex(v);
      if (Object.keys(v)[0] === "score" && ordered.score === v.score) continue;
      next ??= { ...row };
      next[k] = ordered;
    }
    if (next) changed = true;
    return (next ?? row) as T;
  });
  return changed ? out : base;
}

/** An outer count(*) on Transaction counts every matching transaction. A
 * WHERE nested inside percentage() or filter() only affects that aggregate.
 * Restrict this check to a simple event source and an optional app filter. */
export function mislabeledTransactionCount(query: string): string | undefined {
  if (/;|--|\/\*|\\/.test(query)) return;
  const masked = query.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, s => "'" + " ".repeat(s.length - 2) + "'");
  if (!/\bFROM\s+Transaction\b(?!\s*,)/i.test(masked) || masked.match(/\bSELECT\b/gi)?.length !== 1) return;
  // Only consider a standalone count, never a nested or filtered numerator.
  const matches = query.matchAll(/(?:\bSELECT\s+|,\s*)count\s*\(\s*\*\s*\)\s+AS\s+(['"`]?)(errors?|failures?|error count|failure count)\1(?=\s|,|$)/gi);
  for (const match of matches) {
    if (!/count/i.test(masked.slice(match.index, match.index + match[0].length))) continue;
    const before = masked.slice(0, match.index);
    if (before.split("(").length !== before.split(")").length) continue;
    const outer = masked.replace(/\([^()]*\)/g, "").replace(/\([^()]*\)/g, "");
    const filter = /\bWHERE\s+(.+?)(?=\s+(?:SELECT|FACET|SINCE|UNTIL|LIMIT|TIMESERIES|COMPARE|WITH)\b|$)/is.exec(outer);
    if (/\bWHERE\b/i.test(outer) && (!filter || !/^appName\s*(?:=|LIKE)\s*' *'$/i.test(filter[1].trim()))) continue;
    return match[2];
  }
}
