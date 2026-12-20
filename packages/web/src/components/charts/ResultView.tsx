import { Fragment, useRef, useLayoutEffect, lazy, memo, Suspense, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { mislabeledTransactionCount } from "@tracer-sh/shared";
import { Button } from "@/components/ui/button";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { Deferred, revealEvent } from "../../lib/visibility";
import { Markdown } from "../../lib/markdown";
import { hasErrorOutput } from "../../lib/chat-utils";
import type { Threshold } from "./ChartView";
import { HIDDEN_KEYS, dropFlattenedRowCopies, formatValue, isNumericGroup, isPercentileResult, buildColumns, pivotCompareWith, timelineRows, coerceNumeric, periodLabel, percentileColumns, relativeChange, type Column } from "../../lib/result-utils";
import { KeyFigures } from "./KeyFigures";
import { LEGEND_RESERVE } from "./legend-reserve";

// Lazy so recharts and react-json-view-lite stay out of the chat entry chunk.
const LazyTimeseriesChart = lazy(() => import("./ChartView").then((m) => ({ default: m.TimeseriesChart })));
const LazyHistogramChart = lazy(() => import("./ChartView").then((m) => ({ default: m.HistogramChart })));
const LazyJsonTree = lazy(() => import("../ui/JsonTree").then((m) => ({ default: m.JsonTree })));

type ContainerSize = { width: number; height: number };

// Reserves the chart's rendered height (plot + legend) so loading causes no layout jump.
function ChartFallback({ containerSize, plotHeight }: { containerSize?: ContainerSize; plotHeight: number }) {
  if (containerSize) return <div style={{ height: Math.max(containerSize.height - 8, 80) }} />;
  return <div data-capture-pending className="my-2" style={{ height: plotHeight + LEGEND_RESERVE }} />;
}

function TimeseriesChart(props: ComponentProps<typeof LazyTimeseriesChart>) {
  return (
    <Suspense fallback={<ChartFallback containerSize={props.containerSize} plotHeight={280} />}>
      <LazyTimeseriesChart {...props} />
    </Suspense>
  );
}

function HistogramChart(props: ComponentProps<typeof LazyHistogramChart>) {
  return (
    <Suspense fallback={<ChartFallback containerSize={props.containerSize} plotHeight={240} />}>
      <LazyHistogramChart {...props} />
    </Suspense>
  );
}

export function JsonTree(props: ComponentProps<typeof LazyJsonTree>) {
  return (
    <Suspense fallback={<div data-capture-pending className="h-5" />}>
      <LazyJsonTree {...props} />
    </Suspense>
  );
}

// Paths and dotted names have no spaces, so they get a break point after each separator instead of overflowing the cell.
// A separator before a digit stays whole, so "1234.56" never wraps at its decimal point.
// No lookbehind: Safari before 16.4 rejects it, and the iOS app targets iOS 15.
const SEPARATOR = /([/._])(?!\d)/;

// A tap shows the whole value: phones have no hover title. A drag that selects text to copy does not toggle it.
function CellText({ value }: { value: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span className={cn("cursor-default", !open && "line-clamp-2")} title={value} onClick={() => { if (!window.getSelection()?.toString()) setOpen(!open); }}>
      {value.split(SEPARATOR).map((part, i) => <Fragment key={i}>{part}{i % 2 === 1 && <wbr />}</Fragment>)}
    </span>
  );
}

function CellValue({ value, colKey }: { value: unknown; colKey: string }) {
  if (value != null && typeof value === "object" && !Array.isArray(value)) {
    if (isPercentileResult(value)) return <CellText value={formatValue(value, colKey)} />;
    return <JsonTree data={value} collapsed />;
  }
  return <CellText value={formatValue(value, colKey)} />;
}

/** Cap rendered rows — a multi-thousand-row result stalls the frame and janks scrolling. */
const ROW_CAP = 100;

function CappedRows<T>({ items, colSpan, render, totalRows }: { items: readonly T[]; colSpan: number; render: (item: T, i: number) => ReactNode; totalRows?: number }) {
  // Track which items were expanded, so new data in the same slot re-caps.
  const [expandedFor, setExpandedFor] = useState<readonly T[] | null>(null);
  const showAll = expandedFor === items;
  const count = showAll ? items.length : Math.min(ROW_CAP, items.length);
  const top = useRef<HTMLTableRowElement>(null);
  const [range, setRange] = useState({ start: 0, end: 17, above: 0, below: 0 });
  const [full, setFull] = useState(false);
  const heights = useMemo(() => new Map<number, number>(), [items]);
  const windowed = count > 20 && !full;
  const { start, end, above, below } = range;

  useLayoutEffect(() => {
    const marker = top.current;
    const box = marker?.closest<HTMLElement>("[data-result-table]");
    if (!windowed || !marker || !box) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const i = (entry.target as HTMLTableRowElement).sectionRowIndex - 1;
        if (i >= 0) heights.set(start + i, entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
      }
      update();
    });
    for (let row = marker.nextElementSibling; row && !row.hasAttribute("data-spacer"); row = row.nextElementSibling) observer.observe(row);
    const update = () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(box, true)) {
        setFull(true);
        return;
      }
      const y = box.scrollTop;
      const bottom = y + box.clientHeight + 128;
      let offset = 0, first = 0, last = 0, before = 0, after = 0;
      for (let i = 0; i < count; i++) {
        const h = heights.get(i) ?? 31;
        if (offset + h < y - 128) { first++; before += h; }
        if (offset < bottom) last++; else after += h;
        offset += h;
      }
      if (first !== start || last !== end || before !== above || after !== below)
        setRange({ start: first, end: last, above: before, below: after });
    };
    const reveal = (event: Event) => {
      const restore = (event as CustomEvent<(() => void)[]>).detail;
      if (restore) {
        const { scrollTop, scrollLeft } = box;
        restore.push(() => {
          setFull(false);
          requestAnimationFrame(() => box.scrollTo(scrollLeft, scrollTop));
        });
      }
      setFull(true);
    };
    marker.addEventListener(revealEvent, reveal);
    box.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      marker.removeEventListener(revealEvent, reveal);
      box.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [windowed, count, heights, start, end, above, below]);

  const from = windowed ? start : 0;
  const visible = items.slice(from, windowed ? Math.min(end, count) : count);
  return (
    <>
      {windowed && <tr aria-hidden ref={top} data-deferred style={{ height: above }}><td colSpan={colSpan} /></tr>}
      {visible.map((item, i) => render(item, from + i))}
      {windowed && <tr aria-hidden data-spacer style={{ height: below }}><td colSpan={colSpan} /></tr>}
      {!showAll && items.length > ROW_CAP && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={colSpan} className="py-1">
            <Button variant="link" size="xs" className="px-0" onClick={() => setExpandedFor(items)}>
              Show all {items.length} rows
            </Button>
          </TableCell>
        </TableRow>
      )}
      {totalRows != null && totalRows > items.length && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={colSpan} className="py-1 text-xs text-muted-foreground">
            Showing the first {items.length} of {totalRows} rows
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

// shadcn's <Table> wraps its own scroll box, which would break the sticky header; the outer box scrolls instead.
function ResultTable({ head, children }: { head: ReactNode; children: ReactNode }) {
  return (
    <section data-result-table aria-label="Query results" tabIndex={0} className="my-2 max-h-[440px] overflow-auto rounded-md border border-border bg-card">
      <table className="w-full caption-bottom text-[13px] leading-[18px]">
        <TableHeader className="sticky top-0 z-10 bg-card shadow-[inset_0_-1px_0_var(--border)] [&_tr]:border-b-0">
          <TableRow className="hover:bg-transparent">{head}</TableRow>
        </TableHeader>
        <TableBody>{children}</TableBody>
      </table>
    </section>
  );
}

function Th({ children, numeric }: { children: ReactNode; numeric?: boolean }) {
  return <TableHead className={cn("h-8 px-3 text-xs font-medium text-muted-foreground", numeric && "text-right")}>{children}</TableHead>;
}

function Td({ children, numeric }: { children: ReactNode; numeric?: boolean }) {
  return <TableCell className={cn("max-w-[300px] px-3 py-1.5 whitespace-normal text-foreground", numeric && "text-right")}>{children}</TableCell>;
}

// A change of a third or more is the kind a reader should notice first.
const LARGE_CHANGE = 33;

function ChangeCell({ change }: { change: string }) {
  const large = Math.abs(parseFloat(change.replace("\u2212", "-"))) >= LARGE_CHANGE;
  return <Td numeric><span className={cn("text-muted-foreground", large && "font-semibold text-foreground")}>{change || "\u2014"}</span></Td>;
}

const isNumeric = (value: unknown) => coerceNumeric(value) !== null;
const isFigure = (value: unknown) => isNumeric(value) || isNumericGroup(value);

function DataTable({ columns, rows, totalRows }: { columns: Column[]; rows: Record<string, unknown>[]; totalRows?: number }) {
  const numeric = columns.map((col) => isNumeric(col.get(rows[0])));
  return (
    <ResultTable head={columns.map((col, c) => <Th key={col.key} numeric={numeric[c]}>{col.label}</Th>)}>
      <CappedRows
        items={rows}
        colSpan={columns.length}
        totalRows={totalRows}
        render={(row, i) => (
          <TableRow key={i} data-result-row={i} className="hover:bg-muted/40">
            {columns.map((col, c) => (
              <Td key={col.key} numeric={numeric[c]}>
                <CellValue value={col.get(row)} colKey={col.key} />
              </Td>
            ))}
          </TableRow>
        )}
      />
    </ResultTable>
  );
}

function ValueList({ label, items, totalRows }: { label: string; items: readonly unknown[]; totalRows?: number }) {
  return (
    <ResultTable head={<Th>{label}</Th>}>
      <CappedRows
        items={items}
        colSpan={1}
        totalRows={totalRows}
        render={(item, i) => (
          <TableRow key={i} data-result-row={i} className="hover:bg-muted/40">
            <Td><CellText value={formatValue(item)} /></Td>
          </TableRow>
        )}
      />
    </ResultTable>
  );
}

type ResultProps = { query?: string; data: unknown; containerSize?: ContainerSize; threshold?: Threshold; totalRows?: number; provider?: string };

export default memo(function ResultView(props: ResultProps) {
  const rows = props.data;
  if (props.containerSize || !Array.isArray(rows) || rows.length < 8) return <Result {...props} />;
  const series = rows[0] && typeof rows[0] === "object" && "beginTimeSeconds" in rows[0];
  const height = series ? 296 + LEGEND_RESERVE : Math.min(440, 34 + rows.length * 31);
  return <Deferred height={height}><Result {...props} /></Deferred>;
});

const prepared = new WeakMap<object, { query?: string; provider?: string; rows: unknown }>();
function Result({ data, containerSize, threshold, totalRows, provider, query }: ResultProps) {
  // One array per result, so charts keep their memos and an expanded table stays expanded when the view re-renders.
  const normalized = useMemo(() => {
    if (!Array.isArray(data)) return data;
    const prior = prepared.get(data);
    if (prior && prior.provider === provider && prior.query === query) return prior.rows;
    const rows = normalize(data, provider, query);
    prepared.set(data, { query, provider, rows });
    return rows;
  }, [data, provider, query]);

  // Markdown summary from LLM summarizer
  if (typeof data === "string") {
    return (
      <Markdown text={data} className="my-2 rounded-md border border-border bg-card px-4 py-3 text-sm leading-relaxed text-foreground" />
    );
  }

  // Error response from tool
  if (hasErrorOutput(data)) {
    return (
      <div role="alert" className="my-2 rounded-md border border-destructive/25 bg-destructive-tint px-3 py-2 text-[13px] leading-[18px] text-destructive">
        {String(data.error)}
      </div>
    );
  }

  if (data && typeof data === "object" && !Array.isArray(data)) {
    return <JsonTree data={data} />;
  }

  if (!Array.isArray(data) || data.length === 0) {
    return <p className="text-[13px] leading-[18px] text-muted-foreground">No results returned.</p>;
  }

  if (data.every((v: unknown) => typeof v !== "object" || v === null)) {
    return <ValueList label="Value" items={data} totalRows={totalRows} />;
  }

  const rows = normalized as Record<string, unknown>[];

  // A series with no value in any bucket would draw axes with no line and no hint why.
  if ("beginTimeSeconds" in rows[0] && !rows.some((r) => Object.entries(r).some(([k, v]) => !HIDDEN_KEYS.has(k) && v != null && typeof v !== "string"))) {
    return <p className="text-[13px] leading-[18px] text-muted-foreground">No data: every bucket in the window is empty.</p>;
  }

  const hasTimeKeys = "beginTimeSeconds" in rows[0];
  const hasHistogram = rows.length === 1 && Object.keys(rows[0]).some((k) => k.startsWith("histogram."));

  if (hasTimeKeys) return <TimeseriesChart rows={rows} containerSize={containerSize} threshold={threshold} />;
  const timeline = timelineRows(rows);
  if (timeline) return <TimeseriesChart rows={timeline} containerSize={containerSize} threshold={threshold} />;
  if (hasHistogram) return <HistogramChart row={rows[0]} containerSize={containerSize} />;

  // Single-row, single-key array value (e.g. uniques() result)
  if (rows.length === 1) {
    const visibleKeys = Object.keys(rows[0]).filter((k) => !HIDDEN_KEYS.has(k));
    if (visibleKeys.length === 1) {
      const val = rows[0][visibleKeys[0]];
      if (Array.isArray(val) && val.every((v) => typeof v !== "object" || v === null)) {
        return <ValueList label={visibleKeys[0]} items={val} />;
      }
    }
  }

  // COMPARE WITH pivot view
  if ("comparison" in rows[0]) {
    const { facetLabel, valueKeys, periods, grouped } = pivotCompareWith(rows);
    const paired = periods.length === 2;

    // Scalar comparison (no facet): one row per metric
    if (!("facet" in rows[0])) {
      const single = [...grouped.values()][0];
      return (
        <ResultTable head={<><Th>Metric</Th>{periods.map((p) => <Th key={p} numeric>{periodLabel(p)}</Th>)}{paired && <Th numeric>Change</Th>}</>}>
          {valueKeys.map((k) => (
            <TableRow key={k} className="hover:bg-muted/40">
              <Td><CellText value={k} /></Td>
              {periods.map((p) => (
                <Td key={p} numeric><CellValue value={single?.byPeriod.get(p)?.[k]} colKey={k} /></Td>
              ))}
              {paired && <ChangeCell change={relativeChange(single?.byPeriod.get(periods[0])?.[k], single?.byPeriod.get(periods[1])?.[k])} />}
            </TableRow>
          ))}
        </ResultTable>
      );
    }

    // Faceted comparison: pivot table
    return (
      <ResultTable
        head={
          <>
            <TableHead className="sticky left-0 h-8 bg-card px-3 text-xs font-medium text-muted-foreground">{facetLabel}</TableHead>
            {valueKeys.map((k) => [
              ...periods.map((p) => <Th key={`${k}-${p}`} numeric>{valueKeys.length > 1 ? `${k} (${periodLabel(p)})` : periodLabel(p)}</Th>),
              paired && <Th key={`${k}-change`} numeric>{valueKeys.length > 1 ? `${k} (Change)` : "Change"}</Th>,
            ])}
          </>
        }
      >
        <CappedRows
          items={[...grouped.values()]}
          colSpan={1 + valueKeys.length * (periods.length + (paired ? 1 : 0))}
          render={(group, i) => (
            <TableRow key={i} data-result-row={i} className="hover:bg-muted/40">
              <TableCell className="sticky left-0 max-w-[300px] bg-card px-3 py-1.5 whitespace-normal text-foreground">
                <span className="block min-w-[min(40vw,14rem)] [overflow-wrap:anywhere]">{formatValue(group.label, facetLabel)}</span>
              </TableCell>
              {valueKeys.map((k) => [
                ...periods.map((p) => (
                  <Td key={`${k}-${p}`} numeric><CellValue value={group.byPeriod.get(p)?.[k]} colKey={k} /></Td>
                )),
                paired && <ChangeCell key={`${k}-change`} change={relativeChange(group.byPeriod.get(periods[0])?.[k], group.byPeriod.get(periods[1])?.[k])} />,
              ])}
            </TableRow>
          )}
        />
      </ResultTable>
    );
  }

  const columns = buildColumns(rows, query);
  const metricKeys = columns.filter((c) => !c.key.startsWith("facet"));
  const isScalar =
    rows.length === 1 &&
    !("facet" in rows[0]) &&
    metricKeys.length > 0 &&
    metricKeys.every((c) => isFigure(c.get(rows[0])));

  if (isScalar) return <KeyFigures columns={metricKeys} row={rows[0]} />;

  return <DataTable columns={columns} rows={rows} totalRows={totalRows} />;
}
function normalize(data: unknown[], provider?: string, query?: string) {
    const rows = dropFlattenedRowCopies(data, provider);
    if (provider !== "newrelic" || !Array.isArray(rows) || !rows.every(r => r && typeof r === "object")) return rows;
    const alias = query && mislabeledTransactionCount(query);
    // Older tool results may label the denominator as errors. Preserve both
    // the underlying query and the original field name for inspection.
    const corrected = alias ? rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
      [key === alias ? "Transactions (aliased as " + alias + ")" : key, value]))) : rows;
    return percentileColumns(corrected);
}
