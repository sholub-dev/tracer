import { containsAdvice, protectedText } from "./diagnosis.js";
import { z } from "zod";

export const CONFIDENCE = ["confirmed", "likely", "unverified"] as const;

export const FINDING_KIND = ["root_cause", "summary", "answer"] as const;

export const VERDICT = ["problem", "no_problem", "unclear"] as const;

export const NOVELTY = ["new", "recurring"] as const;

const INLINE = "Inline markdown only: **bold** for at most one key fact, `code` only for a name the reader must search for verbatim. No headings, lists, links or HTML.";

const PLAIN = "Write for a person who did not see the investigation: plain words, the name a person uses for each thing (\"error rate\", \"login endpoint\"), never a raw field name, query fragment or id.";

const statementSchema = z.object({
  statement: z.string().describe(`One concrete observation from the cited result, with relevant values and time window. ${PLAIN} ${INLINE}`),
  source: z.string().describe("The exact title of the query in this turn whose result shows the statement."),
});

// Older sessions stored a separate cause section.
const causeSchema = z.object({
  test: z.string().optional(),
  maybe: z.object({ statement: z.string(), check: z.string(), test: z.string().optional() }).optional(),
  alert: z.string().optional(),
  line: z.string().optional(),
  alertLine: z.string().optional(),
  notShown: z.array(z.string()).optional(),
});

/** One sentence of a card that a check replaced; an empty `to` removes it. */
export interface CardEdit { from: string; to: string }

const applyEdits = (value: unknown, edits: CardEdit[]): unknown => {
  if (typeof value === "string") return edits.reduce((text, e) => (text.includes(e.from) ? text.replace(e.from, e.to).replace(/ {2,}/g, " ").trim() || text : text), value);
  if (Array.isArray(value)) return value.map((v) => applyEdits(v, edits));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, applyEdits(v, edits)]));
  return value;
};

/** A card with the outcome of its checks applied: sentences the reviewer replaced, the code-written cause line, and the suspicion dropped when its own test refuted it. */
export function withCheck<T extends { cause?: z.infer<typeof causeSchema> }>(card: T, output: unknown): T {
  // The audit can exhaust its repair budget. Never render the rejected draft as a conclusion.
  if ((output as { withheld?: unknown } | null)?.withheld === true) {
    const indexes = (output as { observations?: unknown }).observations;
    const reviewed = output && typeof output === "object" && "reviewedObservations" in output
      ? z.array(statementSchema).safeParse(output.reviewedObservations)
      : undefined;
    // New records contain the checked text itself. A missing or malformed
    // entry must never fall back to a later edit of the rejected draft.
    const explanation = reviewed
      ? reviewed.success && Array.isArray(indexes) && reviewed.data.length === indexes.length && !containsAdvice(reviewed.data)
        ? reviewed.data : []
      : (card as { explanation?: unknown[] }).explanation?.filter((e, i) => Array.isArray(indexes) && indexes.includes(i) && !containsAdvice(e)) ?? [];
    const gap = (output as { reviewedGap?: unknown }).reviewedGap;
    const unknown = explanation.length && typeof gap === "string" && !containsAdvice(gap) && !protectedText(gap)
      ? gap : "The available evidence did not establish a conclusion.";
    return { kind: "summary", title: "Investigation incomplete", answer: explanation.length ? "I could verify these observations, but the conclusion remains uncertain." : "I could not verify the conclusion.", explanation, unknown } as unknown as T;
  }
  // A successful structured review publishes a checked snapshot. Keep the
  // previous read path for cards recorded before structured reviews.
  if (output && typeof output === "object" && "published" in output) {
    const snapshot = savedFindingSchema.safeParse(output.published)
    if (!snapshot.success || cardUnchecked(output) || containsAdvice(snapshot.data)) return { kind: "summary", title: "Investigation incomplete", answer: "I could not verify the conclusion.", explanation: [] } as unknown as T
    card = snapshot.data as unknown as T
  }
  const o = output as { healthAnswer?: unknown; causeLine?: unknown; alertLine?: unknown; notShown?: unknown; maybeDropped?: unknown; edits?: unknown } | null | undefined;
  const edits = !(o && "published" in o) && Array.isArray(o?.edits) ? (o.edits as CardEdit[]).filter((e) => typeof e?.from === "string" && typeof e.to === "string" && e.from) : [];
  const reviewed = edits.length ? (applyEdits(card, edits) as T) : card;
  const edited = !(o && "published" in o) && typeof o?.healthAnswer === "string" && o.healthAnswer ? { ...reviewed, answer: o.healthAnswer } : reviewed;
  const notShown = Array.isArray(o?.notShown) ? (o.notShown as unknown[]).filter((t): t is string => typeof t === "string" && !!t) : [];
  if (!edited.cause && !notShown.length) return edited;
  const line = typeof o?.causeLine === "string" && o.causeLine ? o.causeLine : undefined;
  const alertLine = typeof o?.alertLine === "string" && o.alertLine ? o.alertLine : undefined;
  const maybe = o?.maybeDropped === true ? undefined : edited.cause?.maybe;
  return { ...edited, cause: line || alertLine || maybe || notShown.length ? { ...(line && { line }), ...(alertLine && { alertLine }), ...(notShown.length && { notShown }), ...(maybe && { maybe }) } : undefined };
}

export const findingSchema = z.object({
  kind: z.enum(FINDING_KIND).describe("Use root_cause for diagnoses, summary for overviews and answer for direct questions."),
  verdict: z.enum(VERDICT).optional().describe("For a diagnosis, what the measurements establish about the problem."),
  confidence: z.enum(CONFIDENCE).optional().describe("For a diagnosis, confirmed requires direct causal evidence and exclusion of credible alternatives."),
  novelty: z.enum(NOVELTY).optional().describe("Only when history establishes whether this happened before."),
  title: z.string().describe("Short, descriptive headline naming the subject and outcome."),
  answer: z.string().describe(`Give the conclusion in a short paragraph. Summarize the key trade-off, impact and deepest supported explanation. Include only the most informative comparison. ${INLINE}`),
  trend: z.string().optional().describe("Exact title of the time series to display inside the answer. Choose the chart that best shows when the main change happened."),
  explanation: z.array(statementSchema).describe("Brief captions for the supporting visuals in reading order. Identify what stands out and when. Do not recite the table or repeat the headline."),
  cause: causeSchema.optional(),
  unknown: z.string().optional().describe("A material gap that remains after following available evidence. Name the missing link once. Omit if already covered."),
  action: z.string().optional().describe(`An action on a system that a tool call in this turn performed and that succeeded, such as closing an issue. Queries are not actions. Omit it otherwise. ${PLAIN}`),
});

export type Finding = z.infer<typeof findingSchema> & { partial?: boolean };

/** A saved card shows a title or an answer. */
export const savedFindingSchema = findingSchema.refine((f) => f.title.trim() || f.answer.trim());

type PartLike = { type: string; state?: string; input?: unknown; output?: unknown };

/** A card the check sent back for fixes: saved in the reply, never shown. */
// Legacy monitor records can have no output or an empty object. A failed
// or interrupted call must never acquire that legacy success meaning.
export const cardRejected = (output: unknown) => !!output && typeof output === "object" &&
  ("error" in output || "recorded" in output && output.recorded !== true);

/** A card recorded after its last send-back while some checks still failed. */
export const cardUnchecked = (output: unknown) => typeof (output as { unchecked?: unknown } | null | undefined)?.unchecked === "string";

export const UNCHECKED_NOTE = "Some claims in this card did not pass the evidence checks; treat them as unverified.";

export const asUnverified = <T extends { unknown?: string }>(card: T) => ({ ...card, confidence: "unverified" as const, unknown: card.unknown ? `${card.unknown} ${UNCHECKED_NOTE}` : UNCHECKED_NOTE });

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const lines = (v: unknown) => text(v).split("\n").map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim()).filter(Boolean);

// Cards saved before the title/answer/explanation shape: headline, chain, impact, gap, details and points (and the older rootCause/evidence).
export function normalizeFinding(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const r = input as Record<string, unknown>;
  if ("answer" in r || "explanation" in r || !("headline" in r || "rootCause" in r)) return r;
  const { headline, rootCause, chain, impact, gap, details, points, evidence, happened, cause, toConfirm, ...rest } = r;
  const statements: { statement: string; source: string }[] = [];
  const push = (statement: unknown, source?: unknown) => { if (text(statement)) statements.push({ statement: text(statement), source: text(source) }); };
  for (const l of Array.isArray(chain) ? chain : []) push((l as { fact?: unknown })?.fact, (l as { query?: unknown })?.query);
  push(happened);
  push(cause);
  for (const d of lines(details)) push(d);
  for (const p of [...(Array.isArray(points) ? points : []), ...(Array.isArray(evidence) ? evidence : [])]) push(typeof p === "string" ? p : (p as { fact?: unknown })?.fact);
  push(impact);
  return {
    ...rest,
    kind: r.kind ?? "root_cause",
    title: "",
    answer: text(headline) || text(rootCause),
    explanation: statements.slice(0, 6),
    ...((text(gap) || text(toConfirm)) && { unknown: text(gap) || text(toConfirm) }),
  };
}

/** The input of the last recorded report_finding call whose input is valid. */
export function findingFromMessages(messages: ReadonlyArray<{ parts: ReadonlyArray<PartLike> }>): Finding | null {
  for (const m of [...messages].reverse()) {
    for (const p of [...m.parts].reverse()) {
      if (p.type !== "tool-report_finding" || p.state !== "output-available" || cardRejected(p.output)) continue;
      const parsed = savedFindingSchema.safeParse(normalizeFinding(p.input));
      if (!parsed.success) continue;
      const f = withCheck(cardUnchecked(p.output) ? asUnverified(parsed.data) : parsed.data, p.output);
      const coverage = (p.output as { coverage?: unknown; withheld?: boolean } | undefined)?.coverage;
      const partial = !(p.output as { withheld?: boolean } | undefined)?.withheld && Array.isArray(coverage) &&
        coverage.some(r => r?.state === "partial" || r?.state === "blocked");
      if (partial) return { ...f, partial: true };
      return f.kind !== "root_cause" ? { kind: f.kind, title: f.title, answer: f.answer, explanation: f.explanation, ...(f.trend && { trend: f.trend }), ...(f.cause && { cause: f.cause }), ...(f.unknown && { unknown: f.unknown }), ...(f.action && { action: f.action }) } : { ...f, confidence: f.confidence ?? "unverified" };
    }
  }
  return null;
}

/** The distinct sources of a card, in first-cited order; a statement's number is its source's index + 1. */
export function findingSources(f: Pick<Finding, "explanation" | "trend">): string[] {
  const seen = new Map<string, string>();
  for (const e of f.explanation) {
    const key = e.source.trim().toLowerCase();
    if (key && !seen.has(key)) seen.set(key, e.source.trim());
  }
  if (f.trend && !seen.has(f.trend.toLowerCase())) seen.set(f.trend.toLowerCase(), f.trend);
  return [...seen.values()];
}

const VERDICT_LABEL: Record<NonNullable<Finding["verdict"]>, string> = { problem: "Problem", no_problem: "No problem", unclear: "Unclear" };

export function findingMarkdown(f: Finding): string {
  const sources = findingSources(f);
  const label = f.partial ? "Partial answer" : f.kind !== "root_cause" ? "" : `${f.verdict ? VERDICT_LABEL[f.verdict] : "Finding"} (${f.confidence ?? "unverified"})`;
  const parts = [
    `${label ? `**${label}:** ` : ""}${f.title ? `${f.title}\n\n` : ""}${f.answer}`,
    f.explanation.length ? `${f.explanation.map((e, i) => `${i + 1}. ${e.statement}`).join("\n")}` : "",
    f.cause?.line ? `**Measured association:** ${f.cause.line}` : "",
    f.cause?.alertLine ? `**Alert:** ${f.cause.alertLine}` : "",
    f.cause?.notShown?.length ? `**Tested, not shown:** ${f.cause.notShown.join("; ")}` : "",
    f.cause?.maybe ? `**Possible cause:** ${f.cause.maybe.statement} ${f.cause.maybe.check}` : "",
    f.action ? `**Action taken:** ${f.action}` : "",
    f.unknown ? `**Unknown:** ${f.unknown}` : "",
    sources.length ? `**Sources:**\n${sources.map((s) => `- ${s}`).join("\n")}` : "",
  ];
  return parts.filter(Boolean).join("\n\n");
}
