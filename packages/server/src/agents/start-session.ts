import type { UIMessage } from "ai";
import {
  DEFAULT_SESSION_TITLE,
  unixNow,
  type SessionKind,
} from "@tracer-sh/shared";
import type { Context } from "../trpc/context.js";
import { chatSessions } from "../db/schema.js";
import { sessionChanged } from "../lib/session-events.js";
import { loadSessionMessages, runChatAgent } from "./base-agent.js";
import { buildRunOptions } from "./chat-run.js";
import { generateSessionTitle } from "./utility/title.js";
import { errorLine } from "../lib/error-line.js";

export interface StartSessionOptions {
  sessionId: string;
  kind: SessionKind;
  message: string;
  /** Scheduled observation boundary in epoch milliseconds. */
  referenceTime?: number;
  /** Fixed title; skips AI title generation. */
  title?: string;
  /** Scope to one provider in direct mode; unified when omitted. */
  provider?: string;
  /** Fires once after the run: when its messages are persisted, or with the error when every attempt failed. */
  onComplete?: (outcome: { error?: string }) => void;
  /** Extra tools for this session only. */
  tools?: Record<string, unknown>;
}

/** Never throws: callers undo their own records on an error, and a throw would leave them behind. */
export async function startAgentSession(
  context: Context,
  options: StartSessionOptions,
): Promise<{ ok: true } | { error: string }> {
  try {
    return await start(context, options);
  } catch (err) {
    console.warn(`[chat] Could not start ${options.sessionId}:`, errorLine(err));
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function start(
  context: Context,
  { sessionId, kind, message, title, provider, onComplete, tools, referenceTime }: StartSessionOptions,
): Promise<{ ok: true } | { error: string }> {
  // runChatAgent's upserts never touch `kind`, so it survives the run; resumed sessions keep theirs.
  const now = unixNow();
  await context.db
    .insert(chatSessions)
    .values({
      id: sessionId,
      title: title ?? DEFAULT_SESSION_TITLE,
      messages: "[]",
      status: "idle",
      kind,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  sessionChanged(sessionId);

  const userMessage: UIMessage = {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: message }],
  };
  const { messages, summary, summaryUpTo } = await loadSessionMessages(context.db, sessionId, userMessage);

  const result = await runChatAgent({
    sessionId,
    referenceTime,
    messages,
    summary,
    summaryUpTo,
    context,
    ...await buildRunOptions(context, { sessionId, kind, scope: provider, extras: tools, onComplete }),
  });

  if (!("error" in result) && !title && messages.length === 1) void generateSessionTitle(context.db, sessionId, message);
  return "error" in result ? { error: result.error ?? "Unknown error" } : { ok: true };
}
