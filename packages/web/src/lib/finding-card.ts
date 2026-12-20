import { hasErrorOutput } from "./chat-utils";
import { containsAdvice, protectedText, CONFIDENCE, FINDING_KIND, NOVELTY, VERDICT, cardRejected, asUnverified, cardUnchecked, normalizeFinding, withCheck, type Finding } from "@tracer-sh/shared";

export interface CardData {
  kind?: Finding["kind"];
  verdict?: Finding["verdict"];
  novelty?: Finding["novelty"];
  confidence?: Finding["confidence"];
  title: string;
  answer: string;
  explanation: Finding["explanation"];
  incomplete?: boolean;
  baselineMissing?: boolean;
  trend?: string;
  citedCalls?: Set<string>;
  cause?: { line?: string; alertLine?: string; notShown?: string[]; maybe?: { statement: string; check: string } };
  unknown: string;
  action: string;
}

type CardPart = { type: string; toolCallId?: string; state?: string; input?: unknown; output?: unknown };

const LEGACY = ["headline", "rootCause", "chain", "impact", "gap", "details", "points", "evidence", "happened", "cause", "toConfirm"];

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** A note that says nothing ("None", "N/A", "Nothing to report") is no note. */
const said = (v: unknown) => {
  const t = str(v);
  return /^(none|n\/a|nothing|nil|no action taken)\s*[.!]?\s*$/i.test(t) || /^none\s*[.:]/i.test(t) ? "" : t;
};

const oneOf = <T extends string>(list: readonly T[], v: unknown) => list.find((x) => x === v);

/** Reads whatever fields a card input has so far; null when it holds nothing to show yet. */
export function partialFinding(input: unknown, streaming = false): CardData | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const legacy = !("title" in raw || "answer" in raw || "explanation" in raw) && LEGACY.some((k) => k in raw);
  const o = (legacy ? normalizeFinding(raw) : raw) as Record<string, unknown>;
  const items = (Array.isArray(o.explanation) ? o.explanation : []).flatMap((e) => {
    const statement = str((e as { statement?: unknown } | null)?.statement);
    return statement ? [{ statement, source: str((e as { source?: unknown }).source) }] : [];
  });
  // The last source is still being typed until a later field starts.
  if (streaming && items.length && !("unknown" in o || "action" in o)) items[items.length - 1].source = "";
  const kind = oneOf(FINDING_KIND, o.kind);
  const data: CardData = {
    kind,
    verdict: oneOf(VERDICT, o.verdict),
    confidence: oneOf(CONFIDENCE, o.confidence) ?? (kind === "root_cause" && !streaming ? "unverified" : undefined),
    novelty: oneOf(NOVELTY, o.novelty),
    title: str(o.title),
    answer: str(o.answer),
    explanation: items,
    ...(str(o.trend) && { trend: str(o.trend) }),
    unknown: said(o.unknown),
    action: said(o.action),
  };
  const cause = o.cause as { maybe?: { statement?: unknown; check?: unknown } } | undefined;
  if (str(cause?.maybe?.statement)) data.cause = { maybe: { statement: str(cause?.maybe?.statement), check: str(cause?.maybe?.check) } };
  return data.title || data.answer || items.length || data.cause ? data : null;
}

/** The card to show. Nothing shows while a card is written or checked, so a card appears once and never changes: the first one a check accepted. After interruption, only individually verified observations can survive a rejected draft. */
export function latestCard(parts: ReadonlyArray<CardPart>, isAnimating: boolean): CardData | null {
  let failed: CardData | null = null;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p.type !== "tool-report_finding" || p.state !== "output-available" && p.state !== "output-error") continue;
    const card = partialFinding(p.input, false);
    if (!card) continue;
    const interrupted = !isAnimating && i === parts.length - 1 && cardRejected(p.output) &&
      (p.output as { withheld?: boolean } | undefined)?.withheld;
    if ((!cardRejected(p.output) || interrupted) && p.state === "output-available") {
      const checked = cardUnchecked(p.output) ? asUnverified(card) : card;
      // Code writes the cause line and drops a suspicion its own test refuted.
      const visible = withCheck(checked, p.output);
      const audit = p.output as { withheld?: boolean; reviewedGap?: unknown; causeUnverified?: boolean; proof?: unknown; baselineMissing?: boolean } | undefined;
      if (audit?.withheld) {
        visible.incomplete = true;
        visible.action = "";
        if (audit.baselineMissing === true) visible.baselineMissing = true;
        if (visible.unknown !== audit.reviewedGap)
          visible.unknown = audit.causeUnverified ? "The cause remains unverified." : "";
      }
      if (Array.isArray(audit?.proof)) {
        // A saved legacy answer can identify a specific call even if a title was reused.
        visible.citedCalls = new Set(audit.proof.flatMap(cell => typeof cell?.call === "string" ? [cell.call] : []));
      }
      return visible;
    }
    failed ??= { ...withCheck(asUnverified(card), { withheld: true }), incomplete: true, unknown: "", action: "" };
  }
  return isAnimating ? null : failed;
}

const succeeded = (p: { state?: string; output?: unknown }) => p.state === "output-available" && !hasErrorOutput(p.output);

/** Resolve citations by title. Ambiguous successful reads stay in the activity list. */
export function matchSources<T extends { input?: unknown; state?: string; output?: unknown; toolCallId?: string }>(sources: string[], parts: ReadonlyArray<T>, cited?: Set<string>): (T | undefined)[] {
  const byTitle = new Map<string, T[]>();
  for (const part of parts) {
    const title = str((part.input as { title?: unknown } | undefined)?.title).toLowerCase();
    const list = byTitle.get(title);
    if (list) list.push(part);
    else byTitle.set(title, [part]);
  }
  return sources.map((s) => {
    const titled = byTitle.get(s.toLowerCase()) ?? [];
    if (cited) {
      const verified = titled.filter(p => p.toolCallId && cited.has(p.toolCallId) && succeeded(p));
      return verified.length === 1 ? verified[0] : undefined;
    }
    const matches = titled.filter(succeeded);
    if (matches.length > 1) return;
    return matches[0] ?? titled.at(-1);
  });
}

const MAX_CHARTS = 3;

/** The standard card draws the queries its facts cite that show best as a picture: a series over time or a breakdown, never a single row of figures or a comparison pivot. Series come first. */
export function chartSources(card: Pick<CardData, "explanation" | "incomplete" | "citedCalls" | "trend">, rowsOf: (source: string) => Record<string, unknown>[] | undefined): string[] {
  if (card.incomplete && !card.citedCalls?.size) return [];
  const unique = (list: string[]) => {
    const seen = new Set<string>();
    return list.map((s) => s.trim()).filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()));
  };
  const facts = card.explanation.map(e => e.source);
  const sources = unique(card.trend ? [card.trend, ...facts] : facts);
  const drawable = sources.flatMap(source => {
    const rows = rowsOf(source);
    if (!rows || rows.length < 2 || containsAdvice(rows) || protectedText(JSON.stringify(rows))) return [];
    const series = typeof rows[0].beginTimeSeconds === "number";
    if (!series && "comparison" in rows[0]) return [];
    if (!facts.includes(source) && !series) return [];
    const end = series ? rows.reduce((max, row) => Math.max(max, Number(row.beginTimeSeconds) || 0), 0) : -Infinity;
    return [{ source, end: series && source === card.trend ? Infinity : end }];
  });
  // Prefer the selected timeline, then the newest series and cited breakdowns.
  return drawable.sort((a, b) => b.end - a.end).slice(0, MAX_CHARTS).map(d => d.source);
}
