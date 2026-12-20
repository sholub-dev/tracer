import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { unixNow } from "@tracer-sh/shared";

export const providerConfigs = sqliteTable("provider_configs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  type: text("type").notNull().unique(),
  config: text("config").notNull(),
  createdAt: integer("created_at")
    .notNull()
    .$defaultFn(() => unixNow()),
});

export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at")
    .notNull()
    .$defaultFn(() => unixNow()),
});

export const toolMemories = sqliteTable("tool_memories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  uid: text("uid"), // stable across devices; set by a trigger when null
  toolName: text("tool_name").notNull(),
  note: text("note").notNull(),
  reviewNote: text("review_note"),
  sourceSessionId: text("source_session_id"), // the session may not exist on another device
  source: text("source").notNull().default("agent"), // "agent" | "user"
  lastUsedAt: integer("last_used_at"), // device state: never synced
  createdAt: integer("created_at")
    .notNull()
    .$defaultFn(() => unixNow()),
}, (t) => [
  index("idx_memories_tool").on(t.toolName),
  uniqueIndex("idx_memories_uid").on(t.uid),
]);

export const chatSessions = sqliteTable("chat_sessions", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  messages: text("messages").notNull(),
  status: text("status").notNull().default("idle"),
  /** Null for normal sessions. "imported" marks legacy rows from the removed PNG import; the kind stays for them. */
  kind: text("kind"),
  /** Compaction: LLM-generated (possibly user-edited) summary of the first summaryUpTo messages. */
  summary: text("summary"),
  /** Count of leading messages covered by the summary. Index-based because
   *  assistant messages can carry empty ids; prefixes are stable here (messages
   *  are only appended or suffix-truncated, never reordered). */
  summaryUpTo: integer("summary_up_to"),
  summaryCreatedAt: integer("summary_created_at"),
  /** How a restart rebuilds the run: the chat scope, or the monitor builder marker. Null: not resumable. */
  runScope: text("run_scope"),
  /** 1 once a restart resumed the run; a second interruption ends it. */
  resumed: integer("resumed").notNull().default(0),
  createdAt: integer("created_at")
    .notNull()
    .$defaultFn(() => unixNow()),
  updatedAt: integer("updated_at")
    .notNull()
    .$defaultFn(() => unixNow()),
  /** When a user message, timer or alert last started a run; orders the session list. Null on rows from before it: use updatedAt. */
  activeAt: integer("active_at"),
}, (t) => [
  index("idx_sessions_status_kind").on(t.status, t.kind, t.id),
  index("idx_sessions_list").on(t.updatedAt, t.kind, t.status, t.id, t.title),
  index("idx_sessions_active").on(sql`coalesce(${t.activeAt}, ${t.updatedAt})`, t.kind, t.status, t.id, t.title),
]);

// Local diagnostic observations never participate in snapshot or sync.
export const observations = sqliteTable("chat_observations", {
  sessionId: text("session_id").notNull().references(() => chatSessions.id, { onDelete: "cascade" }),
  callId: text("call_id").notNull(),
  tool: text("tool").notNull(),
  title: text("title").notNull(),
  payload: text("payload").notNull(),
}, t => [primaryKey({ columns: [t.sessionId, t.callId] })]);

export const chatFiles = sqliteTable("chat_files", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull().references(() => chatSessions.id, { onDelete: "cascade" }),
  messageIndex: integer("message_index").notNull(),
  url: text("url").notNull(),
});

export const monitors = sqliteTable("monitors", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  provider: text("provider").notNull().default("newrelic"),
  query: text("query").notNull(),
  chartQuery: text("chart_query"),
  condition: text("condition").notNull(),
  frequencySeconds: integer("frequency_seconds").notNull().default(60),
  enabled: integer("enabled").notNull().default(1),
  lastCheckedAt: integer("last_checked_at"),
  lastStatus: text("last_status").notNull().default("ok"),
  lastError: text("last_error"),
  sortOrder: integer("sort_order"),
  cardWidth: integer("card_width"),
  alertEnabled: integer("alert_enabled").notNull().default(1),
  createdAt: integer("created_at")
    .notNull()
    .$defaultFn(() => unixNow()),
  updatedAt: integer("updated_at")
    .notNull()
    .$defaultFn(() => unixNow()),
});

export const monitorTriggers = sqliteTable("monitor_triggers", {
  id: text("id").primaryKey(),
  monitorId: text("monitor_id").notNull().references(() => monitors.id, { onDelete: "cascade" }),
  triggeredAt: integer("triggered_at").notNull(),
  value: real("value").notNull(),
  windowStart: integer("window_start").notNull(),
  windowEnd: integer("window_end").notNull(),
  status: text("status").notNull(), // "pending" (waits for a Yes or No) | "investigating" | "muted" | "skipped" | "closed"
  groups: text("groups").notNull(),
  sessionId: text("session_id"),
  /** Null until the session's run is reported to Slack; "failed" when every attempt failed, "done" after a finished run. */
  reported: text("reported"),
  /** The device whose scheduler fired it; synced rows keep the sender's id. */
  deviceId: text("device_id"),
  /** JSON of the finished run's analysis, report, finding and dismissal; null until the run ends. */
  outcome: text("outcome"),
}, (t) => [
  index("idx_triggers_monitor").on(t.monitorId, t.triggeredAt),
  index("idx_triggers_session").on(t.sessionId),
]);

export const alertIssues = sqliteTable("alert_issues", {
  issueId: text("issue_id").primaryKey(),
  monitorId: text("monitor_id").notNull().references(() => monitors.id, { onDelete: "cascade" }),
  triggerId: text("trigger_id").notNull().references(() => monitorTriggers.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  conditionName: text("condition_name").notNull(),
  title: text("title").notNull(),
  severity: text("severity"),
  verdict: text("verdict"), // "stopped" | "ongoing" | "recurring" | "unknown"
  reason: text("reason"),
  state: text("state").notNull(), // "pending" | "watching" | "closed" | "nr_closed" | "left_open"
  lastError: text("last_error"),
  watchUntil: integer("watch_until"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [
  index("idx_alert_issues_state").on(t.state),
  index("idx_alert_issues_session").on(t.sessionId),
  index("idx_alert_issues_condition").on(t.monitorId, t.conditionName),
  index("idx_alert_issues_trigger").on(t.triggerId),
]);

export const actionReceipts = sqliteTable("action_receipts", {
  sessionId: text("session_id").notNull().references(() => chatSessions.id, { onDelete: "cascade" }),
  operation: text("operation").notNull(),
  receipt: text("receipt").notNull(),
}, t => [primaryKey({ columns: [t.sessionId, t.operation] })]);

export const checkHistory = sqliteTable("check_history", {
  sessionId: text("session_id").notNull().references(() => chatSessions.id, { onDelete: "cascade" }),
  scheduled: integer("scheduled").notNull(),
  started: integer("started"),
  missed: integer("missed").notNull(),
  interval: integer("interval"),
}, t => [primaryKey({ columns: [t.sessionId, t.scheduled] })]);

export const sessionTimers = sqliteTable("session_timers", {
  sessionId: text("session_id").primaryKey().references(() => chatSessions.id, { onDelete: "cascade" }),
  fireAt: integer("fire_at"),
  scheduledAt: integer("scheduled_at"),
  scope: text("scope"),
  note: text("note").notNull(),
  setAt: integer("set_at").notNull(),
  repeatSeconds: integer("repeat_seconds"),
  lastAt: integer("last_at"),
}, (t) => [
  index("idx_session_timers_fire").on(t.fireAt),
]);

export const memoryOperations = sqliteTable("memory_operations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  uid: text("uid"), // stable across devices; set by a trigger when null
  sessionId: text("session_id").notNull().references(() => chatSessions.id, { onDelete: "cascade" }),
  operation: text("operation").notNull(), // "create" | "update" | "delete"
  memoryId: integer("memory_id"),
  note: text("note"),
  createdAt: integer("created_at")
    .notNull()
    .$defaultFn(() => unixNow()),
}, (t) => [
  index("idx_memops_session").on(t.sessionId),
  uniqueIndex("idx_memops_uid").on(t.uid),
]);

export const agentRuns = sqliteTable("agent_runs", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull().references(() => chatSessions.id, { onDelete: "cascade" }),
  agentType: text("agent_type").notNull(),
  model: text("model"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cachedInputTokens: integer("cached_input_tokens").notNull().default(0),
  reasoningTokens: integer("reasoning_tokens").notNull().default(0),
  cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
  createdAt: integer("created_at")
    .notNull()
    .$defaultFn(() => unixNow()),
}, (t) => [
  index("idx_agent_runs_session").on(t.sessionId),
]);

/** Change log for two-way sync: one entry per synced row, kept by triggers. */
export const syncRows = sqliteTable("sync_rows", {
  tbl: text("tbl").notNull(),
  rowKey: text("row_key").notNull(),
  changedAt: integer("changed_at").notNull(),
  localAt: integer("local_at").notNull().default(0),
  deleted: integer("deleted").notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.tbl, t.rowKey] }),
  index("idx_sync_rows_local").on(t.localAt),
]);
