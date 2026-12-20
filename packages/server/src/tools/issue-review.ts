import type { ToolSet, ModelMessage, ToolExecutionOptions } from "ai";
import { containsAdvice, protectedText } from "@tracer-sh/shared";
type Report = { severity: string; issues: { issueId: string; status: string; reason: string }[] };

// Gate even the local status write. It can reach notifications and be
// interpreted as a reason to stop watching an alert.
export function checkedIssueReport(
  tool: ToolSet[string],
  review: (input: Report, messages: ModelMessage[], signal?: AbortSignal) => Promise<string | null>,
): ToolSet[string] {
  return {
    ...tool,
    execute: async (input: Report, options: ToolExecutionOptions<unknown>) => {
      const rejected = { error: "Issue status could not be verified. Report the measured state or unknown." };
      if (!tool.execute || options.abortSignal?.aborted || containsAdvice(input) || protectedText(JSON.stringify(input)))
        return rejected;
      try {
        if ((await review(input, options.messages, options.abortSignal)) !== null || options.abortSignal?.aborted)
          return rejected;
      } catch {
        return rejected;
      }
      return tool.execute(input, options);
    },
  };
}
