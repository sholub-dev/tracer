/** All known LLM model IDs — shared between server (resolution) and web (pricing). */
export const KNOWN_MODEL_IDS = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.1-pro-preview",
  "gemini-3.5-flash",
  "gemini-3-flash-preview",
  "gemini-3.1-flash-lite-preview",
  "claude-haiku-4-5-20251001",
] as const;
export type KnownModelId = (typeof KNOWN_MODEL_IDS)[number];

export const DEFAULT_SESSION_TITLE = "New chat";

/**
 * Sentinel `activeProvider` value that selects the cross-provider Unified mode
 * (one agent holding every connected provider's query tools in a single session)
 * rather than a single provider. Flows through the existing activeProvider plumbing.
 */
export const UNIFIED_SCOPE = "__unified__";

/** Most calls in one tRPC batch request; the server refuses a larger batch and the web client splits at this size. */
export const TRPC_MAX_BATCH_SIZE = 50;

export const SESSION_PREFIX = {
  MONITORS: "__monitors__",
} as const;

export const SESSION_KIND = {
  IMPORTED: "imported",
  API: "api",
  MONITOR: "monitor",
} as const;
export type SessionKind = (typeof SESSION_KIND)[keyof typeof SESSION_KIND];

export const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
