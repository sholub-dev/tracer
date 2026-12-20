import type { SetupDriver } from "./driver.js";

/** Settings that belong to one device: they never leave it and a copy or merge never touches them. */
export const LOCAL_SETTING_KEYS = ["device_id", "sync_peer_id", "sync_peer_name", "sync_last_at", "sync_marks"];

// Synced table -> key column that identifies a row on every device, and the column that dates existing rows.
export const SYNC_KEYS: Record<string, { key: string; time?: string }> = {
  provider_configs: { key: "type", time: "created_at" },
  app_settings: { key: "key", time: "updated_at" },
  tool_memories: { key: "uid", time: "created_at" },
  chat_sessions: { key: "id", time: "updated_at" },
  monitors: { key: "id", time: "updated_at" },
  monitor_triggers: { key: "id" },
  alert_issues: { key: "issue_id", time: "updated_at" },
  memory_operations: { key: "uid", time: "created_at" },
  agent_runs: { key: "id", time: "created_at" },
};

// Device state, not content: scheduler ticks write the monitor columns, and opening an
// unread session writes its status. A write to only these must not count as a change to sync.
const UNSYNCED_COLUMNS: Record<string, string[]> = {
  monitors: ["last_checked_at", "last_status", "last_error", "updated_at"],
  chat_sessions: ["status", "run_scope", "resumed"],
  tool_memories: ["last_used_at"],
};

// ROUND, not CAST: the float math lands just under the millisecond, behind the JS clock that sync marks use.
const NOW_MS = "CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)";

// Capacitor owns user_version. A local marker advances in the same transaction as the DDL.
// Recheck legacy imports and incomplete trigger sets even if a marker was copied.
export const localTable = "tracer_local_v2";
export async function runSetup(sqlite: SetupDriver): Promise<void> {
  const [schema] = await sqlite.all(`SELECT
    EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='${localTable}') AND
    (SELECT count(*) FROM sqlite_master WHERE name IN ('chat_sessions','chat_files','chat_observations','action_receipts','check_history','chat_revisions','chat_revision_insert','chat_revision_update')) = 8 AS current,
    EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('dashboards','dashboard_widgets')) AS legacy,
    (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name GLOB 'sync_*') AS triggers`) as { current: number; legacy: number; triggers: number }[];
  if (schema?.current && !schema.legacy && schema.triggers === Object.keys(SYNC_KEYS).length * 3) return;
  await sqlite.exec("BEGIN IMMEDIATE;");
  try {
    await migrate(sqlite);
    await sqlite.exec(`CREATE TABLE IF NOT EXISTS ${localTable} (key TEXT PRIMARY KEY, value TEXT); COMMIT;`);
  } catch (error) {
    try { await sqlite.exec("ROLLBACK;"); } catch { /* retain the migration error */ }
    throw error;
  }
}

async function migrate(sqlite: SetupDriver) {
  await sqlite.exec(`
    CREATE TABLE IF NOT EXISTS provider_configs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL UNIQUE,
      config TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS tool_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_name TEXT NOT NULL,
      note TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      messages TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      kind TEXT,
      summary TEXT,
      summary_up_to INTEGER,
      summary_created_at INTEGER,
      run_scope TEXT,
      resumed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      active_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS chat_observations (
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      call_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      title TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY(session_id, call_id)
    );
    CREATE TABLE IF NOT EXISTS chat_files (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      message_index INTEGER NOT NULL,
      url TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_files_session ON chat_files(session_id);
    CREATE TABLE IF NOT EXISTS chat_revisions (
      session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
      revision TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'newrelic',
      query TEXT NOT NULL,
      chart_query TEXT,
      condition TEXT NOT NULL,
      frequency_seconds INTEGER NOT NULL DEFAULT 60,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_checked_at INTEGER,
      last_status TEXT NOT NULL DEFAULT 'ok',
      last_error TEXT,
      sort_order INTEGER,
      card_width INTEGER,
      alert_enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS monitor_triggers (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      triggered_at INTEGER NOT NULL,
      value REAL NOT NULL,
      window_start INTEGER NOT NULL,
      window_end INTEGER NOT NULL,
      status TEXT NOT NULL,
      groups TEXT NOT NULL,
      session_id TEXT,
      reported TEXT,
      device_id TEXT
    );

    CREATE TABLE IF NOT EXISTS alert_issues (
      issue_id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      trigger_id TEXT NOT NULL REFERENCES monitor_triggers(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      condition_name TEXT NOT NULL,
      title TEXT NOT NULL,
      severity TEXT,
      verdict TEXT,
      reason TEXT,
      state TEXT NOT NULL,
      last_error TEXT,
      watch_until INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS action_receipts (
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      operation TEXT NOT NULL,
      receipt TEXT NOT NULL,
      PRIMARY KEY(session_id, operation)
    );
    CREATE TABLE IF NOT EXISTS check_history (
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      scheduled INTEGER NOT NULL,
      started INTEGER,
      missed INTEGER NOT NULL,
      interval INTEGER,
      PRIMARY KEY(session_id, scheduled)
    );
    CREATE TABLE IF NOT EXISTS session_timers (
      session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
      fire_at INTEGER,
      note TEXT NOT NULL,
      set_at INTEGER NOT NULL
    );

    DROP INDEX IF EXISTS idx_alert_issues_due;
    CREATE INDEX IF NOT EXISTS idx_session_timers_fire ON session_timers(fire_at);
    CREATE INDEX IF NOT EXISTS idx_alert_issues_state ON alert_issues(state);
    CREATE INDEX IF NOT EXISTS idx_memories_tool ON tool_memories(tool_name);
    DROP INDEX IF EXISTS idx_monitors_enabled;
    CREATE INDEX IF NOT EXISTS idx_triggers_monitor ON monitor_triggers(monitor_id, triggered_at);
    CREATE INDEX IF NOT EXISTS idx_triggers_session ON monitor_triggers(session_id);
    DROP INDEX IF EXISTS idx_triggers_recent_session;
    CREATE INDEX IF NOT EXISTS idx_alert_issues_session ON alert_issues(session_id);
    CREATE INDEX IF NOT EXISTS idx_alert_issues_condition ON alert_issues(monitor_id, condition_name);
    CREATE INDEX IF NOT EXISTS idx_alert_issues_trigger ON alert_issues(trigger_id);
    CREATE TABLE IF NOT EXISTS memory_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      operation TEXT NOT NULL,
      memory_id INTEGER,
      note TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      agent_type TEXT NOT NULL,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS idx_memops_session ON memory_operations(session_id);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_session ON agent_runs(session_id);
  `);

  // Back-compat: columns added after initial release. Checked first, because the iOS
  // SQLite plugin logs every failed statement as an error.
  const metadata = new Map<string, Set<string>>();
  async function columns(table: string) {
    if (!metadata.has(table)) metadata.set(table, new Set((await sqlite.all(`PRAGMA table_info(${table})`) as { name: string }[]).map((c) => c.name)));
    return metadata.get(table)!;
  }
  const claimFirings = !(await columns("monitor_triggers")).has("device_id");
  for (const [table, column, type] of [
    ["tool_memories", "review_note", "TEXT"],
    ["tool_memories", "source_session_id", "TEXT"],
    ["tool_memories", "source", "TEXT NOT NULL DEFAULT 'agent'"],
    ["tool_memories", "last_used_at", "INTEGER"],
    ["chat_sessions", "kind", "TEXT"],
    ["session_timers", "repeat_seconds", "INTEGER"],
    ["session_timers", "last_at", "INTEGER"],
    ["session_timers", "scheduled_at", "INTEGER"],
    ["session_timers", "scope", "TEXT"],
    ["chat_sessions", "summary", "TEXT"],
    ["chat_sessions", "summary_up_to", "INTEGER"],
    ["chat_sessions", "summary_created_at", "INTEGER"],
    ["chat_sessions", "run_scope", "TEXT"],
    ["chat_sessions", "resumed", "INTEGER NOT NULL DEFAULT 0"],
    ["chat_sessions", "active_at", "INTEGER"],
    ["monitors", "last_error", "TEXT"],
    ["monitors", "sort_order", "INTEGER"],
    ["monitors", "card_width", "INTEGER"],
    ["monitors", "alert_enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["monitors", "chart_query", "TEXT"],
    ["alert_issues", "reason", "TEXT"],
    ["monitor_triggers", "device_id", "TEXT"],
    ["monitor_triggers", "outcome", "TEXT"],
  ]) {
    const cols = await columns(table);
    if (cols.has(column)) continue;
    cols.add(column);
    await sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  // Firings from before this column were all reported already.
  if (!(await columns("monitor_triggers")).has("reported")) {
    (await columns("monitor_triggers")).add("reported");
    await sqlite.exec(`ALTER TABLE monitor_triggers ADD COLUMN reported TEXT`);
    await sqlite.exec(`UPDATE monitor_triggers SET reported = 'done'`);
  }

  await sqlite.exec(`
    CREATE TRIGGER IF NOT EXISTS chat_revision_insert AFTER INSERT ON chat_sessions
      BEGIN INSERT OR REPLACE INTO chat_revisions VALUES (NEW.id, lower(hex(randomblob(16)))); END;
    CREATE TRIGGER IF NOT EXISTS chat_revision_update AFTER UPDATE OF messages, title, summary ON chat_sessions
      BEGIN INSERT INTO chat_revisions VALUES (NEW.id, lower(hex(randomblob(16))))
        ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision; END;

    CREATE INDEX IF NOT EXISTS idx_sessions_status_kind ON chat_sessions(status, kind, id);
    CREATE INDEX IF NOT EXISTS idx_sessions_list ON chat_sessions(updated_at, kind, status, id, title);
    CREATE INDEX IF NOT EXISTS idx_sessions_active ON chat_sessions(coalesce(active_at, updated_at), kind, status, id, title);
    DROP INDEX IF EXISTS idx_sessions_updated;
    DROP INDEX IF EXISTS idx_agent_runs_type;
  `);

  for (const table of ["tool_memories", "memory_operations"]) {
    const cols = await columns(table);
    if (!cols.has("uid")) await sqlite.exec(`ALTER TABLE ${table} ADD COLUMN uid TEXT`);
    cols.add("uid");
  }
  await sqlite.exec(`
    CREATE TABLE IF NOT EXISTS sync_rows (
      tbl TEXT NOT NULL,
      row_key TEXT NOT NULL,
      changed_at INTEGER NOT NULL,
      local_at INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tbl, row_key)
    );
    UPDATE tool_memories SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
    UPDATE memory_operations SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_uid ON tool_memories(uid);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memops_uid ON memory_operations(uid);
    CREATE TRIGGER IF NOT EXISTS tool_memories_uid AFTER INSERT ON tool_memories WHEN NEW.uid IS NULL
      BEGIN UPDATE tool_memories SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS memory_operations_uid AFTER INSERT ON memory_operations WHEN NEW.uid IS NULL
      BEGIN UPDATE memory_operations SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id; END;
    INSERT OR IGNORE INTO app_settings (key, value) VALUES ('device_id', '${crypto.randomUUID()}');
  `);
  // One line, ending in ";": on iOS a batch with DELETE FROM loses its newlines and its text after the last ";".
  await sqlite.exec("DROP TABLE IF EXISTS dashboard_widgets; DROP TABLE IF EXISTS dashboards; DELETE FROM sync_rows WHERE tbl IN ('dashboards', 'dashboard_widgets'); DELETE FROM chat_sessions WHERE id GLOB '__dashboard__*';");
  // Firings from before this column ran on this device. Only once: a later NULL comes from a peer that lacks the column.
  if (claimFirings) await sqlite.exec(`UPDATE monitor_triggers SET device_id = (SELECT value FROM app_settings WHERE key = 'device_id') WHERE device_id IS NULL`);

  // local_at is this device's own clock for the change; changed_at can carry another device's time after a merge.
  if (!(await columns("sync_rows")).has("local_at")) {
    await sqlite.exec(`ALTER TABLE sync_rows ADD COLUMN local_at INTEGER NOT NULL DEFAULT 0`);
    await sqlite.exec(`UPDATE sync_rows SET local_at = changed_at`);
  }
  await sqlite.exec(`CREATE INDEX IF NOT EXISTS idx_sync_rows_local ON sync_rows(local_at)`);

  const local = LOCAL_SETTING_KEYS.map((k) => `'${k}'`).join(", ");
  const tableColumns = new Map<string, Set<string>>();
  for (const table of Object.keys(SYNC_KEYS)) tableColumns.set(table, await columns(table));
  // Rebuild when the schema version changes.
  const statements: string[] = [];
  for (const [table, { key, time }] of Object.entries(SYNC_KEYS)) {
    const isSettings = table === "app_settings";
    const upsert = (row: "NEW" | "OLD", deleted: 0 | 1) =>
      `INSERT INTO sync_rows (tbl, row_key, changed_at, local_at, deleted) VALUES ('${table}', ${row}.${key}, ${NOW_MS}, ${NOW_MS}, ${deleted})
        ON CONFLICT (tbl, row_key) DO UPDATE SET changed_at = excluded.changed_at, local_at = excluded.local_at, deleted = excluded.deleted;`;
    const when = (row: "NEW" | "OLD") => {
      const conditions = [`${row}.${key} IS NOT NULL`];
      if (isSettings) conditions.push(`${row}.key NOT IN (${local})`);
      return `WHEN ${conditions.join(" AND ")}`;
    };
    const unsynced = UNSYNCED_COLUMNS[table];
    const updateOf = unsynced
      ? ` OF ${[...tableColumns.get(table)!].filter((c) => !unsynced.includes(c)).join(", ")}`
      : "";
    statements.push(
      `DROP TRIGGER IF EXISTS sync_${table}_ins;`,
      `DROP TRIGGER IF EXISTS sync_${table}_upd;`,
      `DROP TRIGGER IF EXISTS sync_${table}_del;`,
      `CREATE TRIGGER sync_${table}_ins AFTER INSERT ON ${table} ${when("NEW")} BEGIN ${upsert("NEW", 0)} END;`,
      `CREATE TRIGGER sync_${table}_upd AFTER UPDATE${updateOf} ON ${table} ${when("NEW")} BEGIN ${upsert("NEW", 0)} END;`,
      `CREATE TRIGGER sync_${table}_del AFTER DELETE ON ${table} ${when("OLD")} BEGIN ${upsert("OLD", 1)} END;`,
      `INSERT OR IGNORE INTO sync_rows (tbl, row_key, changed_at, local_at, deleted)
        SELECT '${table}', ${key}, ${time ? `${time} * 1000` : "0"}, ${time ? `${time} * 1000` : "0"}, 0 FROM ${table}${isSettings ? ` WHERE key NOT IN (${local})` : ""};`,
    );
  }
  await sqlite.exec(statements.join("\n"));
}
