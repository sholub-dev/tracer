import { containsAdvice, findingSchema, findingSources, protectedText, TOOL_NAMES, type Finding } from "@tracer-sh/shared";
import { tool, type ModelMessage, type Tool } from "ai";
import { REVIEW_FAILED, type StepResult } from "../agents/utility/review.js";
import { z } from "zod";
import { key, queryTitles } from "./grounding.js";

type FindingOutput =
  | { recorded: true; proof?: { call: string }[]; audited?: true; withheld?: true; unchecked?: string }
  | { recorded: false; problems: string; next: string };

interface FindingOptions {
  originals?: ReadonlyMap<string, string>;
  turnFrom?: () => number;
  final?: () => boolean;
  stepReads?: () => StepResult[];
  review?: (card: Finding, messages: ModelMessage[], signal?: AbortSignal) => Promise<string | null>;
}

type Submission = Finding & { sourceCalls?: string[] };

function cardProblem(card: Submission, titles: Map<string, string[]>, proof: { call: string }[]) {
  if (protectedText(JSON.stringify(card))) return "Remove personal contact information and credentials.";
  if (containsAdvice(card)) return "Remove recommendations. Report only the diagnosis and evidence.";
  if (titles.size && !card.explanation.length) return "Cite the reads behind the answer.";
  if (card.explanation.some(e => !e.source.trim())) return "Give each observation its source title.";
  for (const source of findingSources(card)) {
    if (!titles.has(key(source))) return `"${source}" is not the title of a successful read in this turn. Available titles: ${[...titles.keys()].join(", ")}`;
    const ids = titles.get(key(source))!;
    const matches = ids.length > 1 ? ids.filter(id => card.sourceCalls?.includes(id)) : ids;
    if (ids.length > 1 && matches.length !== 1) return `Multiple successful reads named "${source}". Include exactly one ID from ${ids.join(", ")} in sourceCalls.`;
    if (matches[0]) proof.push({ call: matches[0] });
  }
}

export function reportFindingTool({
  originals = new Map(), turnFrom = () => 0, final = () => false, stepReads = () => [], review,
}: FindingOptions = {}): Tool<Submission, FindingOutput> {
  return tool({
    description: "Publish the diagnosis. Compare key measurements across the whole requested window with matched history or a target. When signals disagree, lead with mixed results and investigate the deterioration. Scope negative findings to the results searched. Cite exact query titles and select the most informative timeline in trend. Keep scheduling out of the answer. Complete any requested follow-ups after publication. Never suggest fixes.",
    inputSchema: findingSchema.omit({ cause: true, action: true }).extend({
      sourceCalls: z.array(z.string()).optional().describe("Only for duplicate titles. Supply the chosen successful call ID for each ambiguous title."),
    }),
    execute: async (card, { messages, abortSignal }): Promise<FindingOutput> => {
      const turn = messages.slice(Math.max(0, turnFrom()));
      const reads = stepReads();
      const proof: { call: string }[] = [];
      const problems = cardProblem(card, queryTitles(turn, originals, reads), proof) ?? await review?.(card, messages, abortSignal);
      if (!problems) return review ? { recorded: true, audited: true, ...(proof.length && { proof }) } : { recorded: true };

      // Stop when the same draft problem recurs without a fresh read.
      const prior = [...turn].reverse().find(m => m.role === "tool");
      const repeated = !reads.length && prior?.role === "tool" && prior.content.some(p => p.type === "tool-result" &&
        p.toolName === TOOL_NAMES.FINDING && (p.output as { value?: { problems?: string } }).value?.problems === problems);
      if (final() || repeated || problems === REVIEW_FAILED)
        return { recorded: true, withheld: true, unchecked: problems };
      return { recorded: false, problems, next: "Investigate the gap or narrow the claim, then resubmit report_finding." };
    },
  });
}
