import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import type { LanguageModel, streamText } from "ai";
import { readProviderConfig, readAppSettings } from "../db/config-reader.js";
import type { Db } from "../db/driver.js";
import { isTransientError } from "../lib/transient.js";
import { ensureSdkAbortSignals } from "../lib/timeout-signal.js";
import { CONFIG, DEFAULTS, ENV, SETTINGS_KEYS, type ModelConfig } from "../config.js";

export type { ModelConfig };
export type ProviderOptions = Parameters<typeof streamText>[0]["providerOptions"];

type ModelBuilder = (modelId: string) => LanguageModel;

let llmFetch: typeof fetch | undefined;

/** Sends LLM API calls through `fetch` instead of the global one. The iOS app passes the WebView fetch, which streams. */
export function setLlmFetch(fetchImpl: typeof fetch): void {
  ensureSdkAbortSignals();
  llmFetch = withRetryableFailures(fetchImpl);
}

/**
 * The AI SDK retries a failed fetch only for a TypeError "fetch failed" that has a cause.
 * WebKit rejects with a bare TypeError "Load failed", so transient failures are re-thrown in that shape.
 */
export function withRetryableFailures(fetchImpl: typeof fetch): typeof fetch {
  return (async (...args: Parameters<typeof fetch>) => {
    try {
      return await fetchImpl(...args);
    } catch (err) {
      if (isTransientError(err)) {
        throw new TypeError("fetch failed", { cause: err });
      }
      throw err;
    }
  }) as typeof fetch;
}

/** The Vertex host name is built from the location, and the gcloud token goes to that host. */
export function isVertexLocation(location: string): boolean {
  return /^[a-z0-9-]+$/.test(location);
}

/** Empty means no project is picked yet. Older project ids have a domain prefix, such as "example.com:project". */
export const isValidVertexConfig = (projectId: string, location: string) => isVertexProjectId(projectId) && isVertexLocation(location);

export function isVertexProjectId(projectId: string): boolean {
  return /^[a-z0-9.:-]*$/i.test(projectId);
}

/**
 * Each factory receives the provider's stored config record and returns a model
 * builder, or an error if required credentials are missing. API-key providers read
 * `apiKey`; Vertex reads `projectId`/`location` and authenticates via gcloud ADC.
 */
const LLM_FACTORIES: Record<string, (config: Record<string, string> | null) => ModelBuilder | { error: string } | Promise<ModelBuilder | { error: string }>> = {
  anthropic: (config) => {
    if (!config?.apiKey) return { error: "anthropic API key not configured" };
    const baseURL = ENV.ANTHROPIC_BASE_URL
      ? `${ENV.ANTHROPIC_BASE_URL}/v1`
      : undefined;
    // Anthropic rejects calls from a browser context without this header.
    const headers = llmFetch ? { "anthropic-dangerous-direct-browser-access": "true" } : undefined;
    return createAnthropic({ apiKey: config.apiKey, baseURL, fetch: llmFetch, headers });
  },
  google: (config) => {
    if (!config?.apiKey) return { error: "google API key not configured" };
    return createGoogle({ apiKey: config.apiKey, fetch: llmFetch });
  },
  // Loaded on demand: it pulls in google-auth-library, which needs Node.
  "google-vertex": async (config) => {
    if (!config?.projectId) return { error: "Vertex AI project not configured" };
    const location = config.location || "global";
    if (!isValidVertexConfig(config.projectId, location)) return { error: "Vertex AI project or location is not valid" };
    const { createVertex } = await import("@ai-sdk/google-vertex");
    return createVertex({ project: config.projectId, location });
  },
};

interface ResolvedModel {
  model: LanguageModel;
  provider: string;
  modelId: string;
  providerOptions?: ProviderOptions;
}

/** Anthropic rejects a thinking budget between 1 and 1023 tokens. */
export const ANTHROPIC_MIN_THINKING_BUDGET = 1024;

/** Gemini Pro models cannot turn thinking off, so utility calls ask for the smallest budget they accept. */
const UTILITY_GOOGLE_THINKING_BUDGET = 128;

/** Provider options for titles, reviews and memory calls: minimal thinking, no streamed thoughts. */
export function utilityProviderOptions(resolved: Pick<ResolvedModel, "provider" | "modelId">): ProviderOptions | undefined {
  const { provider, modelId } = resolved;
  if ((provider === "google" || provider === "google-vertex") && CONFIG.thinkingModels.has(modelId)) {
    const thinkingConfig = { thinkingBudget: UTILITY_GOOGLE_THINKING_BUDGET, includeThoughts: false };
    return provider === "google-vertex" ? { vertex: { thinkingConfig } } : { google: { thinkingConfig } };
  }
  return undefined;
}

function getProviderOptions(settings: Record<string, unknown>, provider: string, modelId: string): ProviderOptions | undefined {
  // Vertex serves the same Gemini models; it reads provider options under the `vertex`
  // namespace rather than `google`.
  if ((provider === "google" || provider === "google-vertex") && CONFIG.thinkingModels.has(modelId)) {
    const stored = (settings[SETTINGS_KEYS.thinkingBudgetGoogle] as number | undefined) ?? DEFAULTS.thinkingBudgetGoogle;
    const budget = /-pro\b/.test(modelId) ? Math.max(UTILITY_GOOGLE_THINKING_BUDGET, stored) : stored;
    const thinkingConfig = { thinkingBudget: budget, includeThoughts: true };
    return provider === "google-vertex" ? { vertex: { thinkingConfig } } : { google: { thinkingConfig } };
  }
  if (provider === "anthropic") {
    const budget = (settings[SETTINGS_KEYS.thinkingBudgetAnthropic] as number | undefined) ?? DEFAULTS.thinkingBudgetAnthropic;
    // A zero budget means thinking off — "enabled with 0 tokens" is rejected by the API.
    if (budget <= 0) return undefined;
    return { anthropic: { thinking: { type: "enabled", budgetTokens: Math.max(ANTHROPIC_MIN_THINKING_BUDGET, budget) } } };
  }
  return undefined;
}

/** The single model setting: chat, provider agents, and utility agents all resolve here. */
export async function resolveModel(db: Db): Promise<ResolvedModel | { error: string }> {
  ensureSdkAbortSignals();
  const settings = await readAppSettings(db, [SETTINGS_KEYS.chatModel, SETTINGS_KEYS.thinkingBudgetGoogle, SETTINGS_KEYS.thinkingBudgetAnthropic]);
  const config = (settings[SETTINGS_KEYS.chatModel] as ModelConfig | undefined) ?? CONFIG.defaultChatModel;
  const factory = LLM_FACTORIES[config.provider];
  if (!factory) return { error: `Unknown LLM provider: ${config.provider}` };
  const builder = await factory(await readProviderConfig(db, config.provider));
  if (typeof builder !== "function") return builder;
  return { model: builder(config.modelId), provider: config.provider, modelId: config.modelId, providerOptions: getProviderOptions(settings, config.provider, config.modelId) };
}
