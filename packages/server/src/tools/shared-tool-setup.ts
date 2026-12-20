import { inArray } from "drizzle-orm";
import { z } from "zod";
import { tool } from "ai";
import { unixNow } from "@tracer-sh/shared";
import { abortAfter } from "../lib/fetch-retry.js";
import type { Db } from "../db/driver.js";
import { isDataSource, type ProviderRegistry } from "../providers/registry.js";
import type { AfterCompleteParams, ChatMode, MemoryInjection } from "@tracer-sh/shared";
import { toolMemories } from "../db/schema.js";
import { combineSets, memorySetFor } from "./memory-notes.js";
import { applyStepBudget, buildUnifiedModePrompt } from "../lib/shared-prompts.js";
import { injectMemories } from "../agents/chat/query-records.js";
import { diagnosticRead, isDiagnosticRead } from "./diagnostic-reads.js";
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
  toolProviders?: Map<string, object>;
  takeReady?: () => { tools: Record<string, unknown>; hints: string[] };
}

export async function collectBaseTools(
  registry: ProviderRegistry,
  db: Db,
  sessionId?: string,
  mode?: ChatMode,
  activeProvider?: string,
  turn?: { firstQuestion: string; timeZone: string },
): Promise<BaseToolSetup> {
  const [savedMaxSteps] = await Promise.all([
    readAppSetting<number>(db, SETTINGS_KEYS.directModeMaxSteps),
    registry.whenLoaded(activeProvider, !activeProvider).then(() => registry.reconnectDisconnected(activeProvider, !activeProvider)),
  ]);
  const toolProviders = new Map<string, object>();
  const tools: Record<string, unknown> = {};
  const promptFragments: string[] = [];
  const systemPrompts: string[] = [];
  const maxSteps = savedMaxSteps ?? DEFAULTS.directModeMaxSteps;
  const afterCompleteCallbacks: Array<(params: AfterCompleteParams) => void> = [];
  const selected = registry.getAllProviders().filter(p => isDataSource(p) && (!activeProvider || activeProvider === p.type));
  const connectedProviders = selected.filter(p => p.connected);
  const pending = new Set(selected.filter(p => !p.connected && p.getChatTools));
  const memories = await db.select().from(toolMemories).where(inArray(toolMemories.toolName, ["unified", ...selected.map(p => p.type)])).all();
  const groups = new Map<string, typeof memories>();
  for (const m of memories) {
    const group = groups.get(m.toolName) ?? [];
    group.push(m);
    groups.set(m.toolName, group);
  }

  // Chosen once per session, in connected order, so the prompt text stays the same on later turns.
  // Notes of the "unified" source are general: every run carries them within the same budget.
  const general = groups.get("unified") ?? [];
  const touches = new Set<number>();
  const injected = new Map<string, MemoryInjection>();
  for (const p of selected) {
    injected.set(p.type, await memorySetFor(db, sessionId, p.type, [...(groups.get(p.type) ?? []), ...general], turn?.firstQuestion, touches));
  }
  if (touches.size) {
    try { await db.update(toolMemories).set({ lastUsedAt: unixNow() }).where(inArray(toolMemories.id, [...touches])).run(); }
    catch { /* best effort */ }
  }

  // Collect tools from all connected providers
  function attach(provider: (typeof selected)[number], target: Record<string, unknown>, hints: string[]) {
    if (provider.getChatTools) {
      try {
        const kit = provider.getChatTools({
          timeZone: turn?.timeZone,
          memoryContext: {
            toolName: provider.type,
            existingMemories: groups.get(provider.type) ?? [],
            injected: injected.get(provider.type),
          },
          db,
          mode,
        });
        // A connected provider may also supply actions. New connectors
        // must opt their actual read implementations into investigations.
        for (const [name, value] of Object.entries(kit.tools)) {
          if (name === ANALYSIS_TOOL_NAME) tools[name] = beginAnalysisTool;
          else if (isDiagnosticRead(value) && !toolProviders.has(name)) { target[name] = value; toolProviders.set(name, provider); }
        }
        hints.push(...(kit.promptFragments ?? []));
        if (target !== tools && kit.systemPrompt) hints.push(kit.systemPrompt);
        // Collect direct-mode fields from all providers
        if (kit.systemPrompt) systemPrompts.push(kit.systemPrompt);
        if (kit.afterComplete) afterCompleteCallbacks.push(kit.afterComplete);
      } catch (err) {
        console.warn(`[chat-tools] Failed to load tools for ${provider.type}:`, errorLine(err));
      }
    }
  }

  for (const provider of connectedProviders) attach(provider, tools, promptFragments);
  const takeReady = pending.size ? () => {
    const added: Record<string, unknown> = {};
    const hints: string[] = [];
    for (const provider of pending) {
      if (!provider.connected || !registry.getAllProviders().includes(provider)) continue;
      pending.delete(provider);
      attach(provider, added, hints);
      connectedProviders.push(provider);
    }
    return { tools: added, hints };
  } : undefined;
  if (takeReady) {
    tools.wait_for_source = diagnosticRead(tool({
      description: "Wait for a selected source to finish connecting when needed. Its read tools join the next step. Initially pending: " + [...pending].map(p => p.type).join(", "),
      inputSchema: z.object({ source: z.string() }),
      execute: async ({ source }, { abortSignal }) => {
        const p = selected.find(x => x.type === source);
        if (!p || !registry.getAllProviders().includes(p)) return { error: "Source outside the selected scope." };
        if (p.connected) return { ready: true };
        const link = abortAfter(abortSignal, 30_000, "Source still connecting");
        try {
          await Promise.race([registry.ping(p, true), link.stopped]);
          return p.connected ? { ready: true } : { error: "Source unavailable." };
        } finally { link.clear(); }
      },
    }));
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

  if (!systemPrompt && pending.size) systemPrompt = buildUnifiedModePrompt([], maxSteps);
  if (systemPrompt) {
    const unavailable = registry.getAllProviders().filter(p => isDataSource(p) && !p.connected && (!activeProvider || activeProvider === p.type));
    if (unavailable.length) systemPrompt += "\nSources still connecting or unavailable initially: " + unavailable.map(p => p.type).join(", ") + ". Use wait_for_source if needed. State the gap if still unavailable. Do not claim data from these sources.";
    systemPrompt += "\nIssue independent reads together when possible. Wait for evidence before issuing dependent reads.";
  }

  // Chain afterComplete callbacks so all providers run their post-processing
  const afterComplete = afterCompleteCallbacks.length > 0 || takeReady
    ? (params: AfterCompleteParams) => { for (const cb of afterCompleteCallbacks) cb(params); }
    : undefined;

  return { tools, takeReady, toolProviders, promptFragments, systemPrompt, maxSteps, afterComplete, connectedProviders, providerTypes: connectedProviders.map((p) => p.type) };
}
