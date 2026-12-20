type Row = Record<string, unknown>;

// Return the union of the extremes. Relative movement surfaces smaller populations.
// Ranking is descriptive. It implies neither statistical significance nor a verdict.
export function extremes<T>(rows: T[], measures: ((row: T) => number | null)[], limit: number): T[] {
  const selected = new Set<T>();
  for (const measure of measures) {
    const sorted = rows
      .flatMap(row => {
        const n = measure(row);
        return n !== null && Number.isFinite(n) && n !== 0 ? [{ row, n }] : [];
      })
      .sort((a, b) => b.n - a.n);
    for (const { row } of sorted.filter(x => x.n > 0).slice(0, limit)) selected.add(row);
    for (const { row } of sorted
      .filter(x => x.n < 0)
      .slice(-limit)
      .reverse())
      selected.add(row);
  }
  return [...selected];
}

// Provide arithmetic for a single matched comparison. The caller decides
// which changes matter. Nested metrics include provider percentile maps.
export function comparisonChanges(rows: Row[]) {
  if (rows.length !== 2 || rows.some(row => row.facet != null || row.beginTimeSeconds != null)) return;
  const current = rows.find(row => row.comparison === "current");
  const previous = rows.find(row => row.comparison === "previous");
  if (!current || !previous) return;
  const changes: string[] = [];
  function compare(a: Row, b: Row, prefix = "") {
    for (const [name, value] of Object.entries(a)) {
      const prior = b[name];
      const label = prefix + name;
      if (typeof value === "number" && typeof prior === "number") {
        const delta = prior > 0 ? 100 * (value - prior) / prior : undefined;
        const percent = delta === undefined ? "" : " (" + (delta > 0 ? "+" : "") + Number(delta.toPrecision(4)) + "% relative)";
        changes.push(label + ": " + prior + " → " + value + percent);
      } else if (value && prior && typeof value === "object" && typeof prior === "object" && !Array.isArray(value) && !Array.isArray(prior)) {
        compare(value as Row, prior as Row, label + ".");
      }
    }
  }
  compare(current, previous);
  return changes.length ? "Previous → current. Assess each change against its own history and investigate regressions.\n" + changes.join("\n") : undefined;
}
