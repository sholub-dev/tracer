import { eq, like, not, sql, and, ne } from "drizzle-orm";
import { runInTransaction, type Db, type SetupDriver } from "./driver.js";
import { localTable } from "./setup.js";
import { importedMessages } from "../lib/chat-files.js";
import { chatFiles, chatSessions } from "./schema.js";
import { isPacked, PACKED_PREFIX } from "../lib/messages-codec.js";

const byteLength = (text: string) => new TextEncoder().encode(text).length;

/** Rewrites chats saved as plain JSON into the packed, row-capped form. Each chat keeps its sync change time and its updated_at. */
export async function repairChats(db: Db, setupDriver: SetupDriver): Promise<void> {
  if (await db.get(sql`SELECT 1 FROM ${sql.identifier(localTable)} WHERE key = 'packed'`)) return;
  const ids = (await db.select({ id: chatSessions.id }).from(chatSessions).where(and(not(like(chatSessions.messages, `${PACKED_PREFIX}%`)), not(like(chatSessions.messages, "z2:%")))).all()).map((r) => r.id);
  let complete = true;

  let repaired = 0;
  let before = 0;
  let after = 0;
  for (const id of ids) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      const sizes = await runInTransaction(db, async (tx) => {
        const row = await tx.select({ messages: chatSessions.messages }).from(chatSessions).where(and(eq(chatSessions.id, id), ne(chatSessions.status, "streaming"))).get();
        if (!row) { complete = false; return null; }
        if (isPacked(row.messages)) return null;
        const { text: packed, files } = importedMessages(id, row.messages);
        if (!isPacked(packed)) return null;
        for (const file of files) await tx.insert(chatFiles).values(file).run();
        // Proxy drivers return rows as arrays, better-sqlite3 as objects.
        const synced = await tx.get<unknown[] | { changed_at: number } | undefined>(sql`SELECT changed_at FROM sync_rows WHERE tbl = 'chat_sessions' AND row_key = ${id}`);
        const changedAt = Array.isArray(synced) ? synced[0] : synced?.changed_at;
        await tx.update(chatSessions).set({ messages: packed }).where(eq(chatSessions.id, id)).run();
        if (changedAt != null) await tx.run(sql`UPDATE sync_rows SET changed_at = ${changedAt} WHERE tbl = 'chat_sessions' AND row_key = ${id}`);
        return { before: byteLength(row.messages), after: byteLength(packed) };
      });
      if (!sizes) continue;
      repaired++;
      before += sizes.before;
      after += sizes.after;
    } catch (err) {
      complete = false;
      console.warn(`[db] Could not repair chat ${id}:`, err);
    }
  }
  if (complete) await db.run(sql`INSERT OR IGNORE INTO ${sql.identifier(localTable)} (key) VALUES ('packed')`);
  if (repaired === 0) return;

  console.log(`[db] Repaired ${repaired} chats: ${before} bytes before, ${after} bytes after`);
  if (before - after < 16 * 1024 * 1024) return;
  try {
    await setupDriver.exec("VACUUM");
  } catch (err) {
    console.warn("[db] VACUUM failed:", err);
  }
}
