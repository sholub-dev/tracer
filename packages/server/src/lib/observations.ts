import { and, eq, inArray } from "drizzle-orm";
import { deflateSync, inflateSync, strFromU8, strToU8 } from "fflate";
import { isPlainObject, redactSecrets } from "@tracer-sh/shared";
import type { UIMessage } from "ai";
import type { Db } from "../db/driver.js";
import { observations } from "../db/schema.js";
import { fromBase64Url, toBase64Url } from "./base64.js";

// A provider can format and cap its public card without putting the original on the event stream.
const raw = new WeakMap<object, unknown>();
export function withOriginal<T extends object>(output: T, data: unknown): T {
  raw.set(output, data);
  return output;
}

export type Observation = {
  query: unknown;
  observedAt: number;
  window?: { begin: number; end: number };
  rows: unknown;
  coverage: string;
};

const scrub = (text: string) => redactSecrets(text).replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]");

function redact(key: string, v: unknown) {
  if (/^(password|passwd|secret|authorization|api[_-]?key|(?:access|refresh|auth)[_-]?token|token|cookie)$/i.test(key)) return "[secret]";
  return typeof v === "string" ? scrub(v) : v;
}

function pack(data: Observation) {
  return toBase64Url(deflateSync(strToU8(JSON.stringify(data, redact)), { level: 1 }));
}

export async function loadObservation(db: Db, sessionId: string, callId: string, allowed?: Set<string>): Promise<Observation | undefined> {
  const saved = await db.select().from(observations).where(and(eq(observations.sessionId, sessionId), eq(observations.callId, callId))).get();
  if (!saved || (allowed && !allowed.has(saved.tool))) return;
  return JSON.parse(strFromU8(inflateSync(fromBase64Url(saved.payload))));
}

export function observationIds(messages: UIMessage[]) {
  const ids = new Set<string>();
  for (const m of messages) if (m.role === "assistant") for (const p of m.parts) {
    if ("toolCallId" in p && "output" in p && isPlainObject(p.output) && p.output.observationId === p.toolCallId) ids.add(p.toolCallId);
  }
  return ids;
}

// Keep only readings from turns that are still present after an edit. Deleting a session cascades.
export async function pruneObservations(db: Db, sessionId: string, kept: UIMessage[]) {
  const ids = observationIds(kept);
  const rows = await db.select({ id: observations.callId }).from(observations).where(eq(observations.sessionId, sessionId)).all();
  const remove = rows.map(r => r.id).filter(id => !ids.has(id));
  for (let i = 0; i < remove.length; i += 500)
    await db.delete(observations).where(and(eq(observations.sessionId, sessionId), inArray(observations.callId, remove.slice(i, i + 500)))).run();
}

export function observationStore(db: Db, sessionId: string, tools: Set<string>, history: UIMessage[]) {
  const ids = observationIds(history);
  return {
    async save(tool: string, input: unknown, output: unknown, callId: string) {
      if (!tools.has(tool) || !isPlainObject(output) || "error" in output) return;
      const part = Array.isArray(output.parts) && isPlainObject(output.parts[0]) ? output.parts[0] : undefined;
      const rows = raw.get(output) ?? part?.results ?? output.issues;
      if (rows === undefined) return;
      raw.delete(output);
      const page = isPlainObject(rows) ? rows : undefined;
      const continuation = page?.nextPageToken || page?.next_page_token || page?.hasMore || page?.has_more || page?.truncated || output.truncated;
      const analysis = typeof output.analysis === "string" ? output.analysis : "";
      const note = analysis.match(/(?:^|\n)\(?Showing \d+ of \d+ (?:rows|buckets|series|items|spans)\b/)?.[0].replace(/^[\s(]+/, "");
      const fetched = Array.isArray(rows) ? rows.length : undefined;
      const window = part?.window as Observation["window"];
      const coverage = [
        fetched !== undefined && `fetched ${output.fetched ?? fetched}`,
        output.fetched !== undefined && `matched ${fetched}`,
        window && `window ${new Date(window.begin).toISOString()}–${new Date(window.end).toISOString()}`,
        continuation ? "provider partial" : "provider total unknown",
        typeof output.coverage === "string" && output.coverage.replace(/\s+/g, " "),
        note || (analysis.includes("row limit of") ? "query limit reached" : ""),
      ].filter(Boolean).join(", ");
      const data = { rows, query: part?.query ?? input, observedAt: Number(part?.observedAt ?? Date.now()), window, coverage };
      try {
        await db.insert(observations).values({
          sessionId, callId, tool, title: scrub(String((input as { title?: string })?.title ?? tool)), payload: pack(data),
        }).run();
        ids.add(callId);
        output.observationId = callId;
        output.coverage = coverage;
        if (part) part.observationId = callId;
      } catch {
        output.coverage = `${coverage}. Original could not be saved. Only the preview is available.`;
      }
    },
    async list() {
      const rows = await db.select({ id: observations.callId, tool: observations.tool, title: observations.title })
        .from(observations).where(eq(observations.sessionId, sessionId)).all();
      return rows.filter(r => ids.has(r.id) && tools.has(r.tool));
    },
    known: (id: string) => ids.has(id),
    get: (id: string) => ids.has(id) ? loadObservation(db, sessionId, id, tools) : undefined,
  };
}

export type ObservationStore = ReturnType<typeof observationStore>;
