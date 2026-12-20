import { useId, useMemo, useState, type ComponentProps } from "react";
import { useXAxisScale, useYAxisScale, Area, Bar, BarChart, CartesianGrid, Cell, ComposedChart, ReferenceArea, ReferenceDot, ReferenceLine, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartLegend, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { formatClock, formatDateTime, formatShortDate } from "../../lib/format";
import { formatValue, coerceNumeric, expandObjectColumns, mainMemberColumns } from "../../lib/result-utils";
import { splitSeriesLabels } from "../../lib/series-labels";
import { LEGEND_RESERVE } from "./legend-reserve";

const SKIP_KEYS = new Set(["beginTimeSeconds", "endTimeSeconds", "inspectedCount", "facet", "comparison"]);
const MINUTE = 60;
const DAY = 86_400;

type ContainerSize = { width: number; height: number };

export interface Threshold {
  value: number;
  operator: ">" | ">=" | "<" | "<=";
}

interface Series {
  name: string;
  data: { x: number; y: number | null }[];
  dashed?: boolean;
  /** Series that share a group share a color; a comparison period joins its current series. */
  group?: number;
}

const seriesColor = (i: number) => `var(--chart-${(i % 5) + 1})`;
const colorOf = (s: Series, i: number) => seriesColor(s.group ?? i);

const SPIKE_RATIO = 2;
const PEAK_LEAD = 1.5;
const MIN_SPIKE_POINTS = 8;
const MAX_LEGEND_ENTRIES = 5;
// Past this many series the legend is a one-per-row list; a few rows show, the rest expand in place.
const LIST_LEGEND_MIN = 4;
const LIST_LEGEND_ROWS = 3;
const LEGEND_ROW = 22;

const isListLegend = (count: number) => count >= LIST_LEGEND_MIN;
function listLegendRows(count: number, hasPrefix: boolean, expanded: boolean): number {
  const shown = expanded ? count : Math.min(count, LIST_LEGEND_ROWS);
  return shown + (count > LIST_LEGEND_ROWS ? 1 : 0) + (hasPrefix ? 1 : 0);
}

function isSpike(value: number | null, median: number): boolean {
  return value != null && median > 0 && value >= SPIKE_RATIO * median;
}

function seriesMedian(values: (number | null)[]): number {
  const v = values.filter((n): n is number => n != null).sort((a, b) => a - b);
  if (!v.length) return 0;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

// The highest point and the run of spike points around it, or null. Short series have no stable median.
// The peak must also clear everything outside its run by PEAK_LEAD, so a daily cycle with
// several similar highs does not mark one of them.
function findSpike(values: (number | null)[]): { peak: number; from: number; to: number } | null {
  if (values.filter((v) => v != null).length < MIN_SPIKE_POINTS) return null;
  let peak = -1;
  values.forEach((v, i) => { if (v != null && (peak < 0 || v > values[peak]!)) peak = i; });
  const median = seriesMedian(values);
  if (peak < 0 || !isSpike(values[peak], median)) return null;
  let from = peak;
  let to = peak;
  while (from > 0 && isSpike(values[from - 1], median)) from--;
  while (to < values.length - 1 && isSpike(values[to + 1], median)) to++;
  const rest = values.filter((v, i): v is number => v != null && (i < from || i > to));
  return rest.every((v) => values[peak]! >= PEAK_LEAD * v) ? { peak, from, to } : null;
}

// Dotted class names such as org.foo.UserServiceException read as their last segment. Only a capitalized
// last segment counts, so metric keys (average.duration, max.duration), hosts and IPs keep their full name.
function shortName(name: string): string {
  return /^([A-Za-z_$][\w$]*\.)+[A-Z][\w$]*$/.test(name) ? name.slice(name.lastIndexOf(".") + 1) : name;
}

// `flip` puts the pill left of the line, so a spike near the right edge does not clip it.
function SpikePill({ viewBox, text, flip = false }: { viewBox?: { x?: number; y?: number }; text: string; flip?: boolean }) {
  const w = text.length * 6.6 + 18;
  const x = flip ? (viewBox?.x ?? 0) - 8 - w : (viewBox?.x ?? 0) + 8;
  const y = viewBox?.y ?? 0;
  return (
    <g>
      <rect x={x} y={y} width={w} height={20} rx={10} fill="var(--destructive-tint)" />
      <text x={x + w / 2} y={y + 14} textAnchor="middle" fontSize={11} fontWeight={600} fill="var(--destructive)">{text}</text>
    </g>
  );
}

function useSeriesVisibility() {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const toggle = (name: string) =>
    setSelected((prev) => { const next = new Set(prev); if (next.has(name)) next.delete(name); else next.add(name); return next; });
  const isVisible = (name: string) => selected.size === 0 || selected.has(name);
  return { toggle, isVisible };
}

function formatTick(unix: number, span: number): string {
  if (span <= DAY) return formatClock(unix);
  // Keep midnight as a date marker, and show hours between days on short incident windows.
  return span <= 3 * DAY && new Date(unix * 1000).getHours() ? formatClock(unix) : formatShortDate(unix);
}

// About six ticks on local clock boundaries: minutes/hours within a day, whole days beyond.
function timeTicks(min: number, max: number): number[] {
  const span = max - min;
  const ticks: number[] = [];
  if (span <= 0) return [min];
  if (span <= 3 * DAY) {
    const step = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720].map((m) => m * MINUTE).find((s) => span / s <= 7) ?? 360 * MINUTE;
    const offset = -new Date(min * 1000).getTimezoneOffset() * MINUTE;
    for (let t = Math.ceil((min + offset) / step) * step - offset; t <= max; t += step) ticks.push(t);
    return ticks;
  }
  const days = [1, 2, 7, 14, 30].find((d) => span / (d * DAY) <= 7) ?? 30;
  const d = new Date(min * 1000);
  d.setHours(0, 0, 0, 0);
  if (d.getTime() / 1000 < min) d.setDate(d.getDate() + 1);
  for (; d.getTime() / 1000 <= max; d.setDate(d.getDate() + days)) ticks.push(d.getTime() / 1000);
  return ticks;
}

function formatYAxis(value: unknown): string {
  if (value == null) return "—";
  const n = Number(value);
  if (isNaN(n)) return String(value);
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  if (Number.isInteger(n)) return n.toLocaleString();
  // Below 1, three significant digits keep small ticks apart: 0.0075 and 0.015 both read "0.01" at two decimals.
  // From 1 up, two decimals keep 100.5 and 101 apart, which three significant digits would not.
  return String(Number(Math.abs(n) < 1 ? n.toPrecision(3) : n.toFixed(2)));
}

// Union over all rows: a null first bucket must not hide the members a later row expands into.
export function getMetricKeys(rows: Record<string, unknown>[]): string[] {
  const keys = new Set<string>();
  for (const row of rows) for (const k of Object.keys(row)) if (!SKIP_KEYS.has(k) && !isFacetDupe(row, k)) keys.add(k);
  // An all-null raw key is the unexpanded form of an object whose members appear under "<key>." in other rows.
  return [...keys].filter((k) => !([...keys].some((o) => o.startsWith(`${k}.`)) && rows.every((r) => r[k] == null)));
}

function isFacetDupe(row: Record<string, unknown>, key: string): boolean {
  const facet = row.facet;
  if (facet === undefined) return false;
  if (Array.isArray(facet)) return facet.includes(row[key]);
  return row[key] === facet;
}

// Integer-only series are counts: whole-number ticks, and gaps for empty buckets.
function isCountSeries(s: Series): boolean {
  return s.data.every((p) => p.y == null || Number.isInteger(p.y));
}

// Distinct metrics 10x smaller than the largest get a right axis, so a 0-1 rate isn't flat next to request counts.
// A group (a metric and its comparison periods) shares one peak, so its lines stay on one axis.
function rightAxisFlags(series: Series[]): boolean[] {
  const peaks = series.map((s) => Math.max(0, ...s.data.map((p) => Math.abs(p.y ?? 0))));
  const groupPeak = new Map<number, number>();
  series.forEach((s, i) => { if (s.group !== undefined) groupPeak.set(s.group, Math.max(groupPeak.get(s.group) ?? 0, peaks[i])); });
  const shared = series.map((s, i) => (s.group === undefined ? peaks[i] : groupPeak.get(s.group)!));
  const top = Math.max(0, ...shared);
  return shared.map((p) => p > 0 && p * 10 < top);
}

// A comparison chart does not draw the threshold, so it does not block the right axis.
export function usesDualAxis({ hasFacet, hasComparison, threshold }: { hasFacet: boolean; hasComparison: boolean; threshold?: unknown }): boolean {
  return !hasFacet && (hasComparison || !threshold);
}

function SeriesLegend({ series, labels, prefix, isVisible, onToggle, onRight, expanded, onExpand }: { series: Series[]; labels: string[]; prefix: string; isVisible: (name: string) => boolean; onToggle: (name: string) => void; onRight?: boolean[]; expanded?: boolean; onExpand?: (expanded: boolean) => void }) {
  const list = isListLegend(series.length);
  const limit = list ? (expanded ? series.length : LIST_LEGEND_ROWS) : MAX_LEGEND_ENTRIES;
  return (
    <div className={cn("chart-legend flex gap-y-1.5 pt-3", list ? "flex-col items-start" : "flex-wrap justify-center gap-x-4")}>
      {prefix && <span className={cn("w-full truncate text-xs text-muted-foreground/70", !list && "text-center")} title={prefix}>{prefix}</span>}
      {series.slice(0, limit).map((s, i) => {
        const on = isVisible(s.name);
        return (
          <button
            key={s.name}
            type="button"
            title={s.name}
            aria-pressed={on}
            onClick={() => onToggle(s.name)}
            className={cn(
              "flex min-w-0 max-w-full items-center gap-1.5 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
              !on && "line-through opacity-40",
            )}
          >
            <span
              className={cn("h-2 w-2 shrink-0 rounded-[2px]", s.dashed && "border border-dashed bg-transparent")}
              style={s.dashed ? { borderColor: colorOf(s, i) } : { backgroundColor: colorOf(s, i) }}
            />
            <span className="truncate">{shortName(labels[i])}</span>
            {onRight?.[i] && <span className="shrink-0 whitespace-nowrap text-muted-foreground/70">(right axis)</span>}
          </button>
        );
      })}
      {list && series.length > LIST_LEGEND_ROWS ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => onExpand?.(!expanded)}
          className="rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {expanded ? "Show less" : `+${series.length - LIST_LEGEND_ROWS} more`}
        </button>
      ) : !list && series.length > MAX_LEGEND_ENTRIES && <span className="shrink-0 text-xs text-muted-foreground">+{series.length - MAX_LEGEND_ENTRIES} more</span>}
    </div>
  );
}

function ChartFrame({ config, containerSize, plotHeight, legendExtra = 0, label, children }: {
  config: ChartConfig;
  containerSize?: ContainerSize;
  plotHeight: number;
  /** Height the legend needs beyond the one-row reserve. */
  legendExtra?: number;
  label: string;
  children: ComponentProps<typeof ChartContainer>["children"];
}) {
  // The legend reserve is kept without a legend too, so the box matches its loading placeholder.
  const height = (containerSize ? Math.max(containerSize.height - 8, 80) : plotHeight + LEGEND_RESERVE) + legendExtra;
  return (
    <ChartContainer
      config={config}
      role="img"
      aria-label={label}
      className={cn("aspect-auto w-full font-sans [&_[tabindex='-1']]:outline-hidden", !containerSize && "my-2")}
      style={{ height }}
      // A finger that drags across the chart is scrolling the page; a tap still opens the tooltip.
      onTouchMoveCapture={(e) => e.stopPropagation()}
    >
      {children}
    </ChartContainer>
  );
}

// Use the chart's own scales and tooltip index. One path per color avoids a React subtree for each bucket.
function CountBars({ data, run }: { data: Record<string, number | null>[]; run: ReturnType<typeof findSpike> }) {
  const x = useXAxisScale();
  const y = useYAxisScale();
  const paths = useMemo(() => {
    const zero = y?.(0);
    if (!x || !y || zero == null) return;
    const xs = data.map(row => x(row.x));
    let width = 5;
    for (let i = 1; i < xs.length; i++) width = Math.min(width, Math.abs(xs[i]! - xs[i-1]!) * 0.8);
    const paths = ["", ""];
    data.forEach((row, i) => {
      if (row.s0 == null || !row.s0 || xs[i] == null) return;
      const top = y(row.s0);
      if (top == null) return;
      const left = xs[i]! - width / 2;
      const r = Math.min(width / 2, 2, Math.abs(zero - top));
      const hot = run && i >= run.from && i <= run.to;
      paths[hot ? 1 : 0] += `M${left},${zero}V${top+r}q0,-${r} ${r},-${r}h${width-2*r}q${r},0 ${r},${r}V${zero}Z`;
    });
    return paths;
  }, [x, y, data, run]);
  if (!paths) return null;
  return <g pointerEvents="none" data-count-bars="">
    <path d={paths[0]} fill={run ? "var(--muted-foreground)" : "var(--color-s0)"} fillOpacity={run ? 0.35 : 0.7} />
    {run && <path d={paths[1]} fill="var(--destructive)" />}
  </g>;
}

function TimeseriesPlot({ series, containerSize, plotHeight, threshold, dualAxis, sharePrefix }: {
  series: Series[];
  /** Metric keys may share a dotted prefix; facet values such as IPs must not. */
  sharePrefix: boolean;
  containerSize?: ContainerSize;
  plotHeight: number;
  threshold?: Threshold;
  dualAxis: boolean;
}) {
  const { toggle, isVisible } = useSeriesVisibility();
  const [legendExpanded, setLegendExpanded] = useState(false);
  const gradientId = useId();
  const keys = useMemo(() => series.map((_, i) => `s${i}`), [series]);
  const counts = useMemo(() => series.map(isCountSeries), [series]);
  const onRight = useMemo(() => rightAxisFlags(series).map((r) => dualAxis && r), [series, dualAxis]);
  const hasRight = onRight.some(Boolean);

  const { data, xs } = useMemo(() => {
    const lookup = series.map((s) => new Map(s.data.map((p) => [p.x, p.y])));
    const xSet = new Set<number>();
    for (const s of series) s.data.forEach((p) => xSet.add(p.x));
    const xs = [...xSet].sort((a, b) => a - b);
    const rows = xs.map((x) => {
      const row: Record<string, number | null> = { x };
      lookup.forEach((m, i) => { row[`s${i}`] = m.get(x) ?? null; });
      return row;
    });
    return { data: rows, xs };
  }, [series]);

  const { prefix, labels } = useMemo(
    () => (sharePrefix ? splitSeriesLabels(series.map((s) => s.name)) : { prefix: "", labels: series.map((s) => s.name) }),
    [series, sharePrefix],
  );
  const config = useMemo<ChartConfig>(
    () => Object.fromEntries(series.map((s, i) => [keys[i], { label: onRight[i] ? `${labels[i]} (right axis)` : labels[i], color: colorOf(s, i) }])),
    [series, keys, onRight, labels],
  );
  const min = xs[0] ?? 0;
  const max = xs[xs.length - 1] ?? 0;
  const span = max - min;
  const mobile = useIsMobile();
  // Label short, minute-spaced observations at the bucket starts cited in the answer.
  const ticks = useMemo(() => xs.length <= 7 && xs.every((x, i) => !i || x - xs[i - 1] === MINUTE)
    ? xs : timeTicks(min, max), [xs, min, max]);

  const values = series.filter((s) => isVisible(s.name)).flatMap((s) => s.data.map((p) => p.y)).filter((v): v is number => v != null);
  const yMin = Math.min(0, ...values);
  const yMax = Math.max(0, ...values);
  // Recharts pads integer axes to 5 ticks, so a max of 1 would read 0-4.
  const integers = counts.every(Boolean);
  const above = threshold && (threshold.operator === ">" || threshold.operator === ">=");
  // Shading is noise when the safe side is empty, e.g. `count > 0` on a zero-based axis.
  const shade = threshold && (above ? threshold.value > yMin : threshold.value < yMax);

  // A lone `count` series is a per-bucket total, so it draws as bars; averages and other metrics stay lines.
  const single = series.length === 1 ? series[0] : undefined;
  const legendRows = !single && isListLegend(series.length) ? listLegendRows(series.length, !!prefix, legendExpanded) : 1;
  const asBars = !!single && single.name === "count" && counts[0] && !threshold;
  const run = useMemo(() => single ? findSpike(data.map((row) => row.s0)) : null, [single, data]);
  const spike = run ? (data[run.peak] as { x: number; s0: number }) : undefined;
  const fillOpacity = single ? 0.15 : 0.06;

  return (
    <ChartFrame config={config} containerSize={containerSize} plotHeight={plotHeight} legendExtra={(legendRows - 1) * LEGEND_ROW} label={`Chart of ${series.map((s) => s.name).join(", ")}`}>
      <ComposedChart data={data} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
        <defs>
          {keys.map((k) => (
            <linearGradient key={k} id={`${gradientId}${k}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={`var(--color-${k})`} stopOpacity={fillOpacity} />
              <stop offset="1" stopColor={`var(--color-${k})`} stopOpacity={0} />
            </linearGradient>
          ))}
        </defs>
        <CartesianGrid vertical={false} stroke="var(--border)" />
        <XAxis
          dataKey="x"
          type="number"
          scale="time"
          domain={["dataMin", "dataMax"]}
          ticks={ticks}
          tickFormatter={(t: number) => mobile && span > DAY && span <= 3 * DAY ? formatDateTime(t) : formatTick(t, span)}
          interval="preserveStartEnd"
          minTickGap={24}
          tickLine={false}
          axisLine={false}
          tickMargin={8}
        />
        <YAxis
          width="auto"
          tickFormatter={formatYAxis}
          allowDecimals={!integers}
          tickCount={integers ? Math.min(5, Math.max(2, Math.ceil(yMax - yMin) + 1)) : undefined}
          tickLine={false}
          axisLine={false}
        />
        {hasRight && (
          <YAxis yAxisId="right" orientation="right" width="auto" tickFormatter={formatYAxis} tickLine={false} axisLine={false} />
        )}
        {threshold && shade && (
          // recharts fills a missing y1 to the top edge and a missing y2 to the bottom edge
          above
            ? <ReferenceArea y2={threshold.value} fill="var(--destructive)" fillOpacity={0.05} ifOverflow="hidden" />
            : <ReferenceArea y1={threshold.value} fill="var(--destructive)" fillOpacity={0.05} ifOverflow="hidden" />
        )}
        {threshold && (
          <ReferenceLine y={threshold.value} ifOverflow="extendDomain" stroke="var(--destructive)" strokeDasharray="4 4" strokeOpacity={0.8} />
        )}
        <ChartTooltip
          cursor={{ strokeDasharray: "3 3" }}
          content={
            <ChartTooltipContent
              indicator="line"
              className="[&_.font-mono]:font-sans"
              labelFormatter={(_, payload) => (
                <>
                  {formatDateTime(Number(payload?.[0]?.payload?.x))}
                  {prefix && <div className="text-xs font-normal text-muted-foreground">{prefix}</div>}
                </>
              )}
              formatter={(value, name) => (
                <div className="flex w-full items-center justify-between gap-4">
                  <span className="text-muted-foreground">{config[String(name)]?.label}</span>
                  <span className="font-medium text-foreground">{formatValue(value)}</span>
                </div>
              )}
            />
          }
        />
        {!single && <ChartLegend content={<SeriesLegend series={series} labels={labels} prefix={prefix} isVisible={isVisible} onToggle={toggle} onRight={onRight} expanded={legendExpanded} onExpand={setLegendExpanded} />} />}
        {asBars && data.length >= 48 ? (
          <>
            <Area dataKey="s0" name="s0" stroke="none" fill="none" dot={false} activeDot={false} isAnimationActive={false} />
            <CountBars data={data} run={run} />
          </>
        ) : series.map((s, i) => asBars ? (
          <Bar
            key={keys[i]}
            dataKey={keys[i]}
            name={keys[i]}
            hide={!isVisible(s.name)}
            radius={[2, 2, 0, 0]}
            maxBarSize={5}
            fill={spike ? "var(--muted-foreground)" : `var(--color-${keys[i]})`}
            fillOpacity={spike ? 0.35 : 0.7}
            isAnimationActive={false}
          >
            {run && data.map((row, n) => {
              const hot = n >= run.from && n <= run.to;
              return <Cell key={row.x} fill={hot ? "var(--destructive)" : "var(--muted-foreground)"} fillOpacity={hot ? 1 : 0.35} />;
            })}
          </Bar>
        ) : (
          <Area
            key={keys[i]}
            dataKey={keys[i]}
            name={keys[i]}
            yAxisId={onRight[i] ? "right" : undefined}
            hide={!isVisible(s.name)}
            type="monotone"
            stroke={`var(--color-${keys[i]})`}
            strokeWidth={2}
            strokeLinecap="round"
            strokeDasharray={s.dashed ? "6 4" : undefined}
            strokeOpacity={s.dashed ? 0.6 : 1}
            fill={`url(#${gradientId}${keys[i]})`}
            connectNulls={false}
            dot={false}
            activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--card)" }}
            isAnimationActive={false}
          />
        ))}
        {spike && (
          <ReferenceLine x={spike.x} stroke="var(--destructive)" strokeDasharray="4 4" strokeOpacity={0.7} ifOverflow="visible" label={<SpikePill text={`${formatClock(spike.x)} spike`} flip={spike.x - min > span / 2} />} />
        )}
        {spike && !asBars && <ReferenceDot x={spike.x} y={spike.s0} r={5} fill="var(--card)" stroke="var(--destructive)" strokeWidth={2.5} ifOverflow="visible" />}
      </ComposedChart>
    </ChartFrame>
  );
}

export function TimeseriesChart({ rows: raw, containerSize, threshold }: { rows: Record<string, unknown>[]; containerSize?: ContainerSize; threshold?: Threshold }) {
  const monitored = !!threshold;
  const rows = useMemo(() => expandObjectColumns(monitored ? mainMemberColumns(raw) : raw), [raw, monitored]);
  const hasFacet = "facet" in rows[0];
  const hasComparison = "comparison" in rows[0];
  const series = useMemo(
    () => (hasComparison ? compareSeries(rows) : hasFacet ? facetSeries(rows) : simpleSeries(rows)),
    [rows, hasFacet, hasComparison],
  );
  const dualAxis = usesDualAxis({ hasFacet, hasComparison, threshold });
  const plotHeight = hasFacet ? 300 : 280;
  const shared = { plotHeight, threshold: hasComparison ? undefined : threshold };
  // If the smaller metrics still span multiple scales, a percentage can
  // disappear against a count on the right axis. Keep both plots readable.
  if (dualAxis && !threshold && !containerSize && series.length > 2) {
    const right = rightAxisFlags(series);
    const colored = series.map((s, i) => ({ ...s, group: s.group ?? i }));
    const small = colored.filter((_, i) => right[i]);
    if (rightAxisFlags(small).some(Boolean)) {
      const large = colored.filter((_, i) => !right[i]);
      return <>
        {small.length === 1 && <div className="text-xs text-muted-foreground">{small[0].name}</div>}
        <TimeseriesPlot series={small} dualAxis sharePrefix plotHeight={210} />
        {large.length === 1 && <div className="mt-3 text-xs text-muted-foreground">{large[0].name}</div>}
        <TimeseriesPlot series={large} dualAxis sharePrefix plotHeight={180} />
      </>;
    }
  }
  return <TimeseriesPlot series={series} containerSize={containerSize} dualAxis={dualAxis} sharePrefix={!hasFacet} {...shared} />;
}

function simpleSeries(rows: Record<string, unknown>[]): Series[] {
  return getMetricKeys(rows).map((k) => ({
    name: k,
    data: rows.map((r) => ({ x: r.beginTimeSeconds as number, y: coerceNumeric(r[k]) })),
  }));
}

const facetName = (r: Record<string, unknown>) => (Array.isArray(r.facet) ? (r.facet as string[]).join(", ") : String(r.facet));

function facetSeries(rows: Record<string, unknown>[]): Series[] {
  const metricKey = getMetricKeys(rows)[0];
  if (!metricKey) return [];
  const labels: string[] = [];
  const times = new Set<number>();
  const lookup = new Map<number, Map<string, number | null>>();
  for (const r of rows) {
    const label = facetName(r);
    const t = r.beginTimeSeconds as number;
    if (!labels.includes(label)) labels.push(label);
    times.add(t);
    if (!lookup.has(t)) lookup.set(t, new Map());
    lookup.get(t)!.set(label, coerceNumeric(r[metricKey]));
  }
  const sorted = [...times].sort((a, b) => a - b);
  return labels.map((label) => ({
    name: label,
    data: sorted.map((t) => ({ x: t, y: lookup.get(t)?.get(label) ?? null })),
  }));
}

// The earlier period carries its own timestamps, so each non-current period shifts by the gap between first buckets.
export function compareSeries(rows: Record<string, unknown>[]): Series[] {
  const keys = getMetricKeys(rows);
  const earliest = new Map<string, number>();
  for (const r of rows) {
    const p = String(r.comparison);
    earliest.set(p, Math.min(earliest.get(p) ?? Infinity, r.beginTimeSeconds as number));
  }
  const periods = [...earliest.keys()].sort((a, b) => Number(b === "current") - Number(a === "current"));
  const shift = (p: string) => (earliest.has("current") ? earliest.get("current")! - earliest.get(p)! : 0);

  const byFacet = new Map<string, Map<string, Record<string, unknown>[]>>();
  for (const r of rows) {
    const f = r.facet === undefined ? "" : facetName(r);
    const byPeriod = byFacet.get(f) ?? byFacet.set(f, new Map()).get(f)!;
    const p = String(r.comparison);
    (byPeriod.get(p) ?? byPeriod.set(p, []).get(p)!).push(r);
  }
  return [...byFacet].flatMap(([f, byPeriod], fi) =>
    keys.flatMap((k, ki) =>
      periods.map((p) => {
        const base = [f, keys.length > 1 || !f ? k : ""].filter(Boolean).join(" ");
        return {
          name: p === "current" ? base : `${base} (${p})`,
          dashed: p !== "current",
          group: fi * keys.length + ki,
          data: (byPeriod.get(p) ?? [])
            .map((r) => ({ x: (r.beginTimeSeconds as number) + shift(p), y: coerceNumeric(r[k]) }))
            .sort((a, b) => a.x - b.x),
        };
      }),
    ),
  );
}

const histogramConfig = { value: { label: "Count", color: "var(--chart-1)" } } satisfies ChartConfig;

export function HistogramChart({ row, containerSize }: { row: Record<string, unknown>; containerSize?: ContainerSize }) {
  const histKey = Object.keys(row).find((k) => k.startsWith("histogram."));

  const data = useMemo(() => {
    if (!histKey) return [];
    const buckets = row[histKey] as Record<string, number>;
    const boundaries = Object.keys(buckets).map(Number).sort((a, b) => a - b);
    return boundaries.map((b, i) => {
      const next = boundaries[i + 1];
      return { label: next !== undefined ? `${b}–${next}` : `${b}+`, value: buckets[String(b)] };
    });
  }, [row, histKey]);

  if (!histKey) return null;
  const metricName = histKey.replace("histogram.", "");

  return (
    <figure className="my-2">
      <figcaption className="text-xs text-muted-foreground">{metricName} distribution</figcaption>
      <ChartFrame
        config={histogramConfig}
        containerSize={containerSize && { ...containerSize, height: containerSize.height - 16 }}
        plotHeight={240}
        label={`${metricName} distribution`}
      >
        <BarChart data={data} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={12} />
          <YAxis width="auto" tickFormatter={formatYAxis} allowDecimals={false} tickLine={false} axisLine={false} />
          <ChartTooltip cursor={false} content={<ChartTooltipContent indicator="line" className="[&_.font-mono]:font-sans" />} />
          <Bar dataKey="value" fill="var(--color-value)" radius={[2, 2, 0, 0]} maxBarSize={60} isAnimationActive={false} />
        </BarChart>
      </ChartFrame>
    </figure>
  );
}
