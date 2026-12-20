import { deflateSync, inflateSync, strFromU8, strToU8 } from "fflate";
import type { UIMessage } from "ai";
import { isPlainObject, turnStart } from "@tracer-sh/shared";
import { fromBase64Url, toBase64Url } from "./base64.js";

export const PACKED_PREFIX = "z1:";
/** Rows kept per query result; the chat table shows the same number before "Show all". */
export const MAX_SAVED_ROWS = 100;

/** True when the chat UI draws the rows as a table or list, and not as a chart that needs every row. */
function isCappable(rows: unknown[]): boolean {
  const first = rows[0];
  if (!isPlainObject(first)) return rows.every((r) => !isPlainObject(r) && !Array.isArray(r));
  return !("beginTimeSeconds" in first) && !("comparison" in first);
}

/** Caps one query result the way a saved chat does. */
export function capQuery<T>(query: T): T {
  if (!isPlainObject(query) || !Array.isArray(query.results) || query.results.length <= MAX_SAVED_ROWS || !isCappable(query.results)) return query;
  const totalRows = typeof query.totalRows === "number" ? query.totalRows : query.results.length;
  return { ...query, results: query.results.slice(0, MAX_SAVED_ROWS), totalRows };
}

function capList(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  const capped = list.map(capQuery);
  return capped.some((q, i) => q !== list[i]) ? capped : list;
}

function capPart(part: unknown): unknown {
  if (!isPlainObject(part) || !isPlainObject(part.output)) return part;
  const { parts, queries } = part.output;
  const nextParts = capList(parts);
  const nextQueries = capList(queries);
  if (nextParts === parts && nextQueries === queries) return part;
  return { ...part, output: { ...part.output, ...(parts ? { parts: nextParts } : {}), ...(queries ? { queries: nextQueries } : {}) } };
}

/** Keeps the first MAX_SAVED_ROWS rows of table-like query results and records the original count as `totalRows`. Safe to repeat. */
export function capQueryRows(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.parts)) return message;
    const parts = message.parts.map(capPart);
    return parts.some((p, i) => p !== message.parts[i]) ? ({ ...message, parts } as UIMessage) : message;
  });
}

/** The text stored in chat_sessions.messages: capped rows, deflated, base64url. */
export function encodeMessages(messages: UIMessage[]): string {
  return PACKED_PREFIX + toBase64Url(deflateSync(strToU8(JSON.stringify(capQueryRows(messages)))));
}

const PARTS = "z2:";
export const isPacked = (text: string) => text.startsWith(PACKED_PREFIX) || text.startsWith(PARTS);

async function pack(messages: UIMessage[]) {
  const bytes = strToU8(JSON.stringify(capQueryRows(messages)));
  if (bytes.length >= 64_000 && typeof CompressionStream !== "undefined") {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
      return toBase64Url(new Uint8Array(await new Response(stream).arrayBuffer()));
    } catch { /* older WebKit has no raw deflate */ }
  }
  return toBase64Url(deflateSync(bytes));
}

// The immutable prefix is compressed once per run. Each SQLite write remains a self-contained atomic checkpoint.
// The small directory allows a latest-turn read without inflating older results.
export async function turnEncoder(initial: UIMessage[]) {
  const offset = Math.max(0, turnStart(initial) - 1);
  if (!offset) return async (messages: UIMessage[]) => PACKED_PREFIX + await pack(messages);
  const prefix = initial.slice(0, offset);
  const directory = prefix.map(({ id, role }) => ({ id, role, parts: [] }));
  const fixed = PARTS + await pack(directory) + ":" + await pack(prefix) + ":";
  return async (messages: UIMessage[]) => fixed + await pack(messages.slice(offset));
}

const unpack = (part: string) => strFromU8(inflateSync(fromBase64Url(part)));

export function latestMessages(text: string) {
  if (!text.startsWith(PARTS)) return;
  const [, directory, , tail] = text.split(":");
  const headers = JSON.parse(unpack(directory)) as UIMessage[];
  return { offset: headers.length, messages: [...headers, ...JSON.parse(unpack(tail))] as UIMessage[] };
}

export function decodeMessagesJson(text: string): string {
  if (text.startsWith(PARTS)) {
    const [, , prefix, tail] = text.split(":");
    const first = unpack(prefix);
    const last = unpack(tail);
    return first === "[]" ? last : last === "[]" ? first : first.slice(0, -1) + "," + last.slice(1);
  }
  return text.startsWith(PACKED_PREFIX) ? unpack(text.slice(PACKED_PREFIX.length)) : text;
}

export function decodeMessages(text: string): UIMessage[] {
  return JSON.parse(decodeMessagesJson(text)) as UIMessage[];
}
