import { comparisonChanges, extremes } from "../../tools/rank.js";
type Row = Record<string, unknown>;

// Adapt the provider's period labels and composite facets without assuming a workload or KPI.
export function movement(rows: Row[]): string {
  const comparison = comparisonChanges(rows);
  if (comparison) return comparison;
  const groups = new Map<string, { current?: Row; previous?: Row }>();
  for (const row of rows) {
    const period = row.comparison;
    if ((period !== "current" && period !== "previous") || row.facet == null || row.beginTimeSeconds != null) return "";
    const key = JSON.stringify(row.facet);
    const group = groups.get(key) ?? {};
    if (group[period]) return "";
    group[period] = row;
    groups.set(key, group);
  }
  if (groups.size < 2) return "";
  const pairs = [...groups].flatMap(([key, { current, previous }]) => (current && previous ? [{ key, current, previous }] : []));
  const lines = [
    `Matched ${pairs.length} of ${groups.size} returned groups. Missing periods are unknown. Largest changes by difference and proportion (previous → current). Check exposure and investigate consequential changes:`,
  ];
  for (const metric of new Set(pairs.flatMap(p => Object.keys(p.current)))) {
    if (metric === "facet") continue;
    const changes = pairs.flatMap(({ key, current, previous }) => {
      const a = current[metric],
        b = previous[metric];
      return typeof a === "number" && typeof b === "number" ? [{ key, a, b, delta: a - b }] : [];
    });
    const top = extremes(changes, [r => r.delta, r => (r.b ? r.delta / Math.abs(r.b) : null)], 2);
    if (top.length) lines.push(metric + " " + top.map(r => r.key + " " + r.b + " → " + r.a).join(", "));
  }
  return lines.join("\n").slice(0, 4000);
}
