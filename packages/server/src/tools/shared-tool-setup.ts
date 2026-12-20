import type { Db } from "../db/driver.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { AfterCompleteParams, ChatMode, MemoryInjection } from "@tracer-sh/shared";
import { toolMemories } from "../db/schema.js";
import { combineSets, memorySetFor } from "./memory-notes.js";
import { applyStepBudget, buildUnifiedModePrompt } from "../lib/shared-prompts.js";
import { injectMemories } from "../agents/chat/query-records.js";
import { isDiagnosticRead } from "./diagnostic-reads.js";
import { ANALYSIS_TOOL_NAME, beginAnalysisTool } from "./analysis-tool.js";
import { DEFAULTS, SETTINGS_KEYS } from "../config.js";
import { readAppSetting } from "../db/config-reader.js";
import { errorLine } from "../lib/error-line.js";

export interface BaseToolSetup {
  tools: Record<string, unknown>;
  promptFragments: string[];
  systemPrompt?: string;
  /** The run's step limit and the number its prompt names. */
  maxSteps?: number;
  afterComplete?: (params: AfterCompleteParams) => void;
  connectedProviders: ReturnType<ProviderRegistry["getAllProviders"]>;
  /** Types of the providers connected for this run. */
  providerTypes?: string[];
}

export async function collectBaseTools(
  registry: ProviderRegistry,
  db: Db,
  sessionId?: string,
  mode?: ChatMode,
  activeProvider?: string,
): Promise<BaseToolSetup> {
  const [memories, savedMaxSteps] = await Promise.all([
    db.select().from(toolMemories).all(),
    readAppSetting<number>(db, SETTINGS_KEYS.directModeMaxSteps),
    registry.whenLoaded().then(() => registry.reconnectDisconnected()),
  ]);
  const tools: Record<string, unknown> = {};
  const promptFragments: string[] = [];
  const systemPrompts: string[] = [];
  const maxSteps = savedMaxSteps ?? DEFAULTS.directModeMaxSteps;
  const afterCompleteCallbacks: Array<(params: AfterCompleteParams) => void> = [];
  let connectedProviders = registry.getAllProviders().filter((p) => p.connected && ["newrelic", "posthog", "gcp"].includes(p.type));

  // Filter to active provider if specified (exclusive toggle)
  if (activeProvider) {
    connectedProviders = connectedProviders.filter((p) => p.type === activeProvider);
  }

  // Chosen once per session, in connected order, so the prompt text stays the same on later turns.
  // Notes of the "unified" source are general: every run carries them within the same budget.
  const general = memories.filter((m) => m.toolName === "unified");
  const injected = new Map<string, MemoryInjection>();
  for (const p of connectedProviders) {
    injected.set(p.type, await memorySetFor(db, sessionId, p.type, [...memories.filter((m) => m.toolName === p.type), ...general]));
  }

  // Collect tools from all connected providers
  for (const provider of connectedProviders) {
    if (provider.getChatTools) {
      try {
        const kit = provider.getChatTools({
          memoryContext: {
            toolName: provider.type,
            existingMemories: memories.filter((m) => m.toolName === provider.type),
            injected: injected.get(provider.type),
          },
          db,
          mode,
        });
        // A connected provider may also supply actions. New connectors
        // must opt their actual read implementations into investigations.
        for (const [name, value] of Object.entries(kit.tools)) {
          if (name === ANALYSIS_TOOL_NAME) tools[name] = beginAnalysisTool;
          else if (isDiagnosticRead(value)) tools[name] = value;
        }
        promptFragments.push(...(kit.promptFragments ?? []));
        // Collect direct-mode fields from all providers
        if (kit.systemPrompt) systemPrompts.push(kit.systemPrompt);
        if (kit.afterComplete) afterCompleteCallbacks.push(kit.afterComplete);
      } catch (err) {
        console.warn(`[chat-tools] Failed to load tools for ${provider.type}:`, errorLine(err));
      }
    }
  }

  const providerFragmentCount = promptFragments.length;
  const hasProviderTools = Object.keys(tools).length > 0;

  // System prompt assembly:
  // - unified: ONE coherent prompt — shared intro/discipline/analysis once + each provider's
  //   role-less fragment (begin_analysis already comes from the merged direct tools).
  // - direct: a single connected provider supplies its own complete system prompt.
  let systemPrompt: string | undefined;
  if (hasProviderTools && mode === "unified") {
    systemPrompt = providerFragmentCount > 0
      ? injectMemories(
          buildUnifiedModePrompt(promptFragments, maxSteps),
          // Unified holds every connected provider's tools, so surface all their memories
          // (direct mode injects the active provider's memories via its own systemPrompt).
          {
            toolName: "unified",
            existingMemories: memories.filter((m) => connectedProviders.some((p) => p.type === m.toolName)),
            injected: combineSets(connectedProviders.map((p) => injected.get(p.type)!)),
          },
        )
      : undefined;
  } else if (hasProviderTools && systemPrompts.length > 0) {
    // Provider prompts are built at load, before the setting is known.
    systemPrompt = applyStepBudget(systemPrompts.join("\n\n---\n\n"), maxSteps);
  }

  // Chain afterComplete callbacks so all providers run their post-processing
  const afterComplete = afterCompleteCallbacks.length > 0
    ? (params: AfterCompleteParams) => { for (const cb of afterCompleteCallbacks) cb(params); }
    : undefined;

  return { tools, promptFragments, systemPrompt, maxSteps, afterComplete, connectedProviders, providerTypes: connectedProviders.map((p) => p.type) };
}
