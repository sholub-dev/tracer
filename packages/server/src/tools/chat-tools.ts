import { isDiagnosticRead } from "./diagnostic-reads.js";
import { beginAnalysisTool } from "./analysis-tool.js";
import type { Db } from "../db/driver.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { ChatMode } from "@tracer-sh/shared";
import { setTimerTool } from "./timer-tool.js";
import { reportFindingTool } from "./finding-tool.js";
import { askUserTool } from "./ask-tool.js";
import { collectBaseTools, type BaseToolSetup } from "./shared-tool-setup.js";

type ChatToolsResult = Omit<BaseToolSetup, "connectedProviders" | "tools"> & {
  tools: Record<string, unknown> | undefined;
};

export async function collectChatTools(
  registry: ProviderRegistry,
  db: Db,
  sessionId: string | undefined,
  mode: ChatMode,
  activeProvider?: string,
  turn?: { firstQuestion: string; timeZone: string },
): Promise<ChatToolsResult> {
  const { tools, takeReady, toolProviders, promptFragments, systemPrompt, maxSteps, afterComplete, connectedProviders, providerTypes } =
    await collectBaseTools(registry, db, sessionId, mode, activeProvider, turn);

  // Debug chat returns undefined tools when no providers are connected,
  // so server.ts can show a "no providers configured" fallback prompt.
  if (connectedProviders.length === 0 && Object.keys(tools).length === 0) {
    return { tools: undefined, promptFragments: [] };
  }

  return { tools, takeReady, toolProviders, promptFragments, systemPrompt, maxSteps, afterComplete, providerTypes };
}

/** Keep local timers separate from provider permissions. Automated chat rechecks cannot re-arm themselves. */
export function withSessionTools(
  tools: Record<string, unknown>, db: Db, sessionId: string, extras: Record<string, unknown> = {},
  monitor = false, interactive = false,
): Record<string, unknown> {
  const allowed = monitor ? ["read_past_session", "report_alert_summary", "report_issue_status", "dismiss_alert"] : ["read_past_session"];
  const local = Object.fromEntries(Object.entries(extras).filter(([name]) => allowed.includes(name)));
  const reads = Object.fromEntries(Object.entries(tools).filter(([, v]) => v === beginAnalysisTool || isDiagnosticRead(v)));
  return {
    ...reads, ...local,
    ...(monitor || interactive ? { set_timer: setTimerTool(db, sessionId, monitor) } : {}),
    report_finding: reportFindingTool(), ask_user: askUserTool(),
  };
}
