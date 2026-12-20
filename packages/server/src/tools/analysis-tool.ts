import { TOOL_NAMES } from "@tracer-sh/shared";
import { tool, type Tool, type ModelMessage } from "ai";
import { z } from "zod";
import { REVIEW_FAILED } from "../agents/utility/review.js";

type Review = (proposal: string, messages: ModelMessage[], signal?: AbortSignal) => Promise<string | null>;

export function createBeginAnalysisTool(review?: Review): Tool<{ conclusion: string }, { feedback: string } | { error: string }> {
  return tool({
    description: "Get an independent second opinion on your interpretation of the evidence so far. Optional.",
    inputSchema: z.object({ conclusion: z.string().describe("Your conclusion, supporting observations and any open questions.") }),
    execute: async ({ conclusion }, { messages, abortSignal }) => {
      if (!review) return { error: REVIEW_FAILED };
      const feedback = await review(conclusion, messages, abortSignal);
      if (feedback === REVIEW_FAILED) return { error: feedback };
      return { feedback: feedback ?? "No material problems found." };
    },
  });
}

export const beginAnalysisTool = createBeginAnalysisTool();
export const ANALYSIS_TOOL_NAME = TOOL_NAMES.BEGIN_ANALYSIS;
