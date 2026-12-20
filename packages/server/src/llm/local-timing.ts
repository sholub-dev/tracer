import type { Db } from "../db/driver.js";

// Process-local totals only. No request content, provider identifiers or diagnostic data.
type Phase = "setup" | "queue" | "provider" | "save" | "retry" | "model" | "review" | "utility" | "firstOutput" | "repair" | "attempt";
type Totals = Partial<Record<Phase, { count: number; ms: number }>>;
const recent = new WeakMap<Db, Map<string, Totals>>();

export function timingFor(db: Db, id: string) {
  return recent.get(db)?.get(id);
}

export function recordTime(db: Db, id: string, phase: Phase, ms: number) {
  if (!Number.isFinite(ms)) return;
  let sessions = recent.get(db);
  if (!sessions) recent.set(db, sessions = new Map());
  let totals = sessions.get(id);
  if (!totals) {
    sessions.set(id, totals = {});
    if (sessions.size > 200) sessions.delete(sessions.keys().next().value!);
  }
  const entry = totals[phase] ??= { count: 0, ms: 0 };
  entry.ms += Math.round(ms);
  entry.count++;
}

const foreground = new WeakMap<Db, Set<Promise<void>>>();

export function trackInvestigation(db: Db) {
  let active = foreground.get(db);
  if (!active) foreground.set(db, active = new Set());
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  active.add(done);
  return () => { active.delete(done); finish(); };
}

// Defer optional calls while foreground work is pending. Allow eventual progress under sustained use.
export async function whenQuiet(db: Db) {
  const active = foreground.get(db);
  if (!active?.size) return;
  const deadline = Date.now() + 60_000;
  while (active.size && Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all([...active]), new Promise<void>(resolve => { timer = setTimeout(resolve, deadline - Date.now()); })]);
    clearTimeout(timer);
  }
}
