import type { FileUIPart, UIMessage } from "ai";
import { eq, and, inArray } from "drizzle-orm";
import { chatFiles } from "../db/schema.js";
import type { Db } from "../db/driver.js";
import { decodeMessages, encodeMessages, isPacked } from "./messages-codec.js";

const PREFIX = "tracer-file:";
type StoredFile = typeof chatFiles.$inferInsert;

// Only the encrypted local store uses references. The model and the portable snapshot always receive originals.
export function separateFiles(sessionId: string, input: UIMessage[]) {
  const files: StoredFile[] = [];
  const messages = input.map((message, messageIndex) => {
    if (message.role !== "user" || !message.parts?.some(p => p.type === "file")) return message;
    const parts = message.parts.map(part => {
      if (part.type !== "file" || !part.url?.startsWith("data:") || part.url.length < 64_000) return part;
      const id = crypto.randomUUID();
      files.push({ id, sessionId, messageIndex, url: part.url });
      return { ...part, url: PREFIX + id };
    });
    return { ...message, parts };
  });
  return { files, messages };
}

export async function originals(db: Db, sessionId: string, messages: UIMessage[]): Promise<UIMessage[]> {
  const ids = messages.flatMap(m => m.parts?.flatMap(p => p.type === "file" && p.url?.startsWith(PREFIX) ? [p.url.slice(PREFIX.length)] : []) ?? []);
  if (!ids.length) return messages;
  const rows = await db.select().from(chatFiles).where(and(eq(chatFiles.sessionId, sessionId), inArray(chatFiles.id, ids))).all();
  const urls = new Map(rows.map(r => [PREFIX + r.id, r.url]));
  return messages.map(m => ({ ...m, parts: m.parts.map(p => {
    if (p.type !== "file" || !p.url?.startsWith(PREFIX)) return p;
    const url = urls.get(p.url);
    if (!url) throw new Error("Missing saved attachment");
    const { thumbnail: _, ...rest } = p as FileUIPart & { thumbnail?: string };
    return { ...rest, url };
  }) }));
}

export async function portableMessages(tx: Db, id: string, text: string) {
  if (!isPacked(text)) return text;
  const messages = decodeMessages(text);
  const full = await originals(tx, id, messages);
  return full !== messages || text.startsWith("z2:") ? encodeMessages(full) : text;
}

export function importedMessages(id: string, text: string) {
  const input = decodeMessages(text);
  if (!Array.isArray(input) || !input.length || !input.every(m => m && Array.isArray(m.parts))) return { text, files: [] };
  if (input.some(m => m.parts.some(p => p.type === "file" && p.url?.startsWith(PREFIX)))) throw new Error("Invalid portable attachment");
  const { messages, files } = separateFiles(id, input);
  return { text: files.length || !isPacked(text) ? encodeMessages(messages) : text, files };
}
