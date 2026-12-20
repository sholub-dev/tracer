import { clearSessionMemories } from "../tools/memory-notes.js";
import { changed } from "../lib/session-events.js";
import { decodeMessages } from "../lib/messages-codec.js";
import { pruneObservations } from "../lib/observations.js";
import { importedMessages } from "../lib/chat-files.js";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { runInTransaction, type Db } from "../db/driver.js";
import * as schema from "../db/schema.js";
import { failedWindowEnds } from "../monitors/store.js";
import { LOCAL_SETTING_KEYS, SYNC_KEYS } from "../db/setup.js";
import { batches, checkRows, checkShape, FORMAT, isDesktopOnly, readSyncRows, readTable, SESSION_RUN_STATE, TABLES, type SyncRow } from "./snapshot.js";

type Row = Record<string, any>;

export interface SyncPayload {
  format: number;
  tables: Record<string, Row[]>;
  rows: SyncRow[];
}

// Parents before children. Follow-up timers stay on their device.
const SYNCED = TABLES.filter(([name]) => name in SYNC_KEYS);
const tableOf = new Map(SYNCED);

// Child table -> [foreign key property, parent table]: a child without its parent is skipped.
const PARENTS: Record<string, [string, string][]> = {
  monitor_triggers: [["monitorId", "monitors"]],
  alert_issues: [["monitorId", "monitors"], ["triggerId", "monitor_triggers"]],
  memory_operations: [["sessionId", "chat_sessions"]],
  agent_runs: [["sessionId", "chat_sessions"]],
};

// Each device numbers these itself, so the remote id is never copied.
const LOCAL_IDS = new Set(["provider_configs", "tool_memories", "memory_operations"]);
const MONITOR_RUNTIME = ["lastCheckedAt", "lastStatus", "lastError"];
const SESSION_RUN_COLUMNS = Object.keys(SESSION_RUN_STATE);

/** The property name and column of a table's sync key. */
function keyOf(name: string): { prop: string; column: any } {
  const [prop, column] = Object.entries(getTableColumns(tableOf.get(name)!) as Record<string, any>).find(([, c]) => c.name === SYNC_KEYS[name].key)!;
  return { prop, column };
}

const CHUNK = 500;

/** The rows of one table whose column value is in `values`, read in chunks that stay under the SQL variable limit. */
async function readWhere(tx: Db, name: string, column: any, values: unknown[]): Promise<Row[]> {
  const found: Row[] = [];
  for (let i = 0; i < values.length; i += CHUNK) {
    found.push(...(await readTable(tx, name, tableOf.get(name)!, inArray(column, values.slice(i, i + CHUNK) as never[]))));
  }
  return found;
}

/** With `since`, only the rows this device changed at or after that local time, deletes included. */
export async function exportSyncPayload(db: Db, since?: number): Promise<SyncPayload> {
  const tables: SyncPayload["tables"] = {};
  let rows: SyncRow[] = [];
  await runInTransaction(db, async (tx) => {
    rows = await readSyncRows(tx, since);
    if (since === undefined) {
      for (const [name, table] of SYNCED) tables[name] = await readTable(tx, name, table);
      return;
    }
    const changed = new Map<string, string[]>();
    for (const r of rows) {
      const keys = changed.get(r.tbl);
      if (keys) keys.push(r.row_key);
      else changed.set(r.tbl, [r.row_key]);
    }
    for (const [name] of SYNCED) tables[name] = await readWhere(tx, name, keyOf(name).column, changed.get(name) ?? []);
    // The receiver maps a memory operation to its memory through the memory's uid, even when the memory did not change.
    const have = new Set(tables.tool_memories.map((m) => m.id));
    const wanted = [...new Set(tables.memory_operations.map((o) => o.memoryId as number | null))].filter((id): id is number => id != null && !have.has(id));
    tables.tool_memories.push(...(await readWhere(tx, "tool_memories", schema.toolMemories.id, wanted)));
  });
  return { format: FORMAT, tables, rows };
}

function omit(row: Row, keys: string[]): Row {
  const copy = { ...row };
  for (const key of keys) delete copy[key];
  return copy;
}

/**
 * Applies the remote rows that changed after the local ones. The newest change wins and ties keep the local row.
 * Returns how many rows were written and deleted per table.
 */
export async function mergeSyncPayload(db: Db, remote: SyncPayload): Promise<{ applied: Record<string, number>; deleted: Record<string, number> }> {
  checkShape(remote);
  if (remote.format !== FORMAT) throw new Error("The data comes from a different Tracer version. Update both apps to the same version.");
  const applied: Record<string, number> = {};
  const deleted: Record<string, number> = {};
  for (const [name, table] of SYNCED) {
    applied[name] = deleted[name] = 0;
    checkRows(name, table, remote.tables[name] ?? []);
  }

  // Cleared only after the commit: a rolled-back merge keeps the monitor, so it keeps its failed windows too.
  // A changed monitor retries at once, like an edit.
  const changedMonitors: string[] = [];
  const merged = await runInTransaction(db, async (tx) => {
    const newer = new Map<string, SyncRow[]>();
    const incomingKeys = new Map<string, SyncRow[]>();
    for (const entry of remote.rows) {
      if (!tableOf.has(entry.tbl) || (entry.tbl === "app_settings" && LOCAL_SETTING_KEYS.includes(entry.row_key))) continue;
      const entries = incomingKeys.get(entry.tbl);
      if (entries) entries.push(entry);
      else incomingKeys.set(entry.tbl, [entry]);
    }
    const log: SyncRow[] = [];
    for (const [name, entries] of incomingKeys) {
      const changes: SyncRow[] = [];
      for (let i = 0; i < entries.length; i += CHUNK) {
        const part = entries.slice(i, i + CHUNK);
        const local = await tx.select({ key: schema.syncRows.rowKey, time: schema.syncRows.changedAt }).from(schema.syncRows)
          .where(and(eq(schema.syncRows.tbl, name), inArray(schema.syncRows.rowKey, part.map(e => e.row_key)))).all();
        const times = new Map(local.map(row => [row.key, row.time]));
        for (const entry of part) if (entry.changed_at > (times.get(entry.row_key) ?? -1)) changes.push(entry);
      }
      newer.set(name, changes);
    }

    for (const [name, table] of [...SYNCED].reverse()) {
      for (const part of batches((newer.get(name) ?? []).filter(e => e.deleted))) {
        const keys = part.map(e => e.row_key);
        await tx.delete(table).where(inArray(keyOf(name).column, keys)).run();
        log.push(...part);
        if (name === "monitors") changedMonitors.push(...keys);
        deleted[name] += part.length;
      }
    }

    const memoryUid = new Map<unknown, unknown>((remote.tables.tool_memories ?? []).map((m) => [m.id, m.uid]));
    for (const [name, table] of SYNCED) {
      const { prop, column } = keyOf(name);
      const incoming = new Map((remote.tables[name] ?? []).map((r) => [String(r[prop]), r]));
      const candidates = (newer.get(name) ?? []).filter(e => !e.deleted && incoming.has(e.row_key));
      if (!candidates.length) continue;
      const parents = new Map<string, Set<unknown>>();
      for (const [fk, parent] of PARENTS[name] ?? []) {
        const ids = [...new Set(candidates.map(e => incoming.get(e.row_key)![fk]))];
        const key = keyOf(parent).column;
        const found = new Set<unknown>();
        for (let i = 0; i < ids.length; i += CHUNK) {
          const rows = await tx.select({ key }).from(tableOf.get(parent)!).where(inArray(key, ids.slice(i, i + CHUNK))).all();
          for (const row of rows) found.add(row.key);
        }
        parents.set(fk, found);
      }
      const localIds = new Map<string, number>();
      if (name === "memory_operations") {
        const uids = [...new Set(candidates.map(e => String(memoryUid.get(incoming.get(e.row_key)!.memoryId))))];
        for (let i = 0; i < uids.length; i += CHUNK) {
          const { uid, id } = schema.toolMemories;
          const rows = await tx.select({ uid, id }).from(schema.toolMemories).where(inArray(uid, uids.slice(i, i + CHUNK))).all();
          for (const row of rows) if (row.uid) localIds.set(row.uid, row.id);
        }
      }
      const files: (typeof schema.chatFiles.$inferInsert)[] = [];
      const groups = new Map<string, { rows: Row[]; updates: string[] }>();
      for (const entry of candidates) {
        const row = incoming.get(entry.row_key)!;
        if (isDesktopOnly(name, row) || [...parents].some(([fk, keys]) => !keys.has(row[fk]))) continue;
        let values = LOCAL_IDS.has(name) ? omit(row, ["id"]) : row;
        if (name === "memory_operations") {
          const uid = memoryUid.get(row.memoryId);
          values = { ...values, memoryId: uid == null ? null : localIds.get(String(uid)) ?? null };
        }
        let insert = values;
        // The toggles sync; the check state and a note's last use stay on their device.
        if (name === "monitors") values = insert = omit(values, MONITOR_RUNTIME);
        if (name === "tool_memories") values = insert = omit(values, ["lastUsedAt"]);
        if (name === "chat_sessions") {
          // A new session arrives idle; an existing one keeps the run state of this device.
          const saved = importedMessages(values.id, values.messages);
          files.push(...saved.files);
          values = { ...values, messages: saved.text };
          insert = { ...values, ...SESSION_RUN_STATE };
          values = omit(values, SESSION_RUN_COLUMNS);
        }
        const updates = Object.keys(omit(values, [prop])).sort();
        const key = updates.join(",");
        let group = groups.get(key);
        if (!group) groups.set(key, group = { rows: [], updates });
        group.rows.push(insert);
        log.push(entry);
        applied[name]++;
        if (name === "monitors") changedMonitors.push(entry.row_key);
      }
      const columns = getTableColumns(table);
      for (const { rows, updates } of groups.values()) {
        const set = Object.fromEntries(updates.map(k => [k, sql`excluded.${sql.identifier(columns[k].name)}`]));
        for (const part of batches(rows)) {
          if (name === "chat_sessions") {
            // A remote rename or follow-up must not erase evidence that exists only on this device.
            const incoming = new Map(part.map(r => [r.id, r.messages]));
            const { id, messages } = schema.chatSessions;
            const withEvidence = tx.select({ id: schema.observations.sessionId }).from(schema.observations)
              .where(inArray(schema.observations.sessionId, [...incoming.keys()]));
            const local = await tx.select({ id, messages }).from(schema.chatSessions).where(inArray(id, withEvidence)).all();
            for (const previous of local) {
              const next = incoming.get(previous.id);
              if (previous.messages === next) continue;
              const old = decodeMessages(previous.messages);
              const kept = decodeMessages(next).filter((m, i) => m.role === "assistant" && JSON.stringify(m) === JSON.stringify(old[i]));
              await pruneObservations(tx, previous.id, kept);
            }
            await tx.delete(schema.chatFiles).where(inArray(schema.chatFiles.sessionId, [...incoming.keys()])).run();
          }
          await tx.insert(table).values(part as never).onConflictDoUpdate({ target: column, set: set as never }).run();
        }
      }
      for (const part of batches(files)) await tx.insert(schema.chatFiles).values(part).run();
    }
    // Restore remote conflict times after the triggers finish. The local watermark stays on this device's clock.
    const at = Date.now();
    for (const part of batches(log)) {
      await tx.insert(schema.syncRows).values(part.map(e => ({ tbl: e.tbl, rowKey: e.row_key, changedAt: e.changed_at, localAt: at, deleted: e.deleted })))
        .onConflictDoUpdate({ target: [schema.syncRows.tbl, schema.syncRows.rowKey], set: {
          changedAt: sql`excluded.changed_at`, localAt: at, deleted: sql`excluded.deleted`,
        } }).run();
    }
    return { applied, deleted };
  });
  for (const id of changedMonitors) failedWindowEnds.delete(id);
  if (Object.values(applied).some(Boolean) || Object.values(deleted).some(Boolean)) {
    clearSessionMemories();
    changed("reset");
  }
  return merged;
}
