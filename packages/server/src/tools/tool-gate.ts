import type { ObservationStore } from "../lib/observations.js";
import { TOOL_NAMES } from "@tracer-sh/shared";

export const MAX_CONCURRENT_READS = 4;

/** Tools that change state: each runs alone, in call order. Every other tool is a read. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  ...Object.values(TOOL_NAMES),
  "report_issue_status",
  "dismiss_alert",
  "set_timer",
  "add_jira_comment",
  "post_slack_message",
  "ack_nr_issue",
  "close_nr_issue",
  "create_memory",
  "update_memory",
  "delete_memory",
]);

/** A read that finished in the current step. */
export interface ReadResult {
  callId?: string;
  toolName: string;
  input: unknown;
  text: string;
}

type Lane = { active: number; limit: number; writing?: boolean };
type Waiter = { run: Lane; source?: Lane; write: boolean; start: () => void };
const pending: Waiter[] = [];
const capacity = new WeakMap<object, Lane>();

// Reserve both slots in one operation. A blocked read may be overtaken by an
// independent read, but never by a write and never across a write in its run.
function pump() {
  const waiting = new Set<Lane>();
  const barriers = new Set<Lane>();
  for (let i = 0; i < pending.length; ) {
    const job = pending[i];
    const { run, source, write } = job;
    const blocked = run.writing || barriers.has(run) || (write ? run.active || waiting.has(run) : run.active >= run.limit);
    if (blocked || (source && source.active >= source.limit)) {
      waiting.add(run);
      if (write) barriers.add(run);
      i++;
      continue;
    }
    pending.splice(i, 1);
    if (source) source.active++;
    run.active++;
    run.writing = write;
    job.start();
  }
}

function acquire(run: Lane, provider: object | undefined, write: boolean, signal?: AbortSignal): Promise<() => void> {
  if (provider && !capacity.has(provider)) capacity.set(provider, { active: 0, limit: MAX_CONCURRENT_READS });
  const source = provider && capacity.get(provider);
  return new Promise((resolve, reject) => {
    const waiter: Waiter = { run, source, write, start: () => {
      signal?.removeEventListener("abort", cancel);
      resolve(() => {
        run.active--;
        run.writing = false;
        if (source) source.active--;
        pump();
      });
    } };
    function cancel() {
      const index = pending.indexOf(waiter);
      if (index >= 0) pending.splice(index, 1);
      reject(signal?.reason ?? new Error("Aborted"));
      pump();
    }
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    pending.push(waiter);
    pump();
  });
}

export async function providerRead<T>(provider: object, signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  const release = await acquire({ active: 0, limit: 1 }, provider, false, signal);
  try {
    if (signal?.aborted) throw signal.reason;
    return await read();
  } finally { release(); }
}

export function createToolGate(maxReads = MAX_CONCURRENT_READS, providers?: Map<string, object>, store?: ObservationStore, timing?: (phase: "queue" | "provider" | "save", ms: number) => void, operation?: { turn: string; position: number }) {
  const lane = { active: 0, limit: maxReads };
  const inFlight = new Map<string, { signal?: AbortSignal; task: Promise<unknown>; followers: ((output: unknown) => Promise<void>)[] }>();
  let finished: ReadResult[] = [];

  /** The result as the model reads it: the tool's own model output when it has one, else the JSON of the output. */
  const readText = async (def: unknown, input: unknown, output: unknown, toolCallId: string | undefined): Promise<string> => {
    try {
      const toModelOutput = (def as { toModelOutput?: (a: unknown) => unknown } | null)?.toModelOutput;
      const shaped = toModelOutput ? await toModelOutput.call(def, { toolCallId, input, output }) : output;
      const value = (shaped as { type?: string; value?: unknown } | null)?.value;
      if (typeof value === "string") return value;
      return JSON.stringify(shaped !== null && typeof shaped === "object" && "value" in shaped ? value : shaped) ?? "";
    } catch {
      return "";
    }
  };

  /** Returns the tools with each `execute` held by the gate; tool properties other than `execute` stay as they are. */
  function gateTools<T extends Record<string, unknown>>(tools: T): T {
    const gated: Record<string, unknown> = {};
    for (const [name, def] of Object.entries(tools)) {
      const execute = (def as { execute?: (...args: unknown[]) => unknown } | null)?.execute;
      if (typeof execute !== "function") {
        gated[name] = def;
        continue;
      }
      const write = WRITE_TOOLS.has(name);
      gated[name] = {
        ...(def as object),
        execute: async (input: unknown, options?: { abortSignal?: AbortSignal; toolCallId?: string }) => {
          const signal = options?.abortSignal;
          const provider = providers?.get(name);
          const args = input as { query?: string; shiftWeeks?: number; refresh?: boolean } | undefined;
          const key = provider && (name === "execute_nrql" || name === "execute_hogql") && args?.query && !args.refresh
            ? JSON.stringify([name, args.query, args.shiftWeeks]) : undefined;
          // Reads separated by a write or explicit refresh are independent observations.
          if (write || args?.refresh) inFlight.clear();
          const other = key && inFlight.get(key);
          const record = async (output: unknown) => {
            const text = await readText(def, input, output, options?.toolCallId);
            finished.push({ ...(options?.toolCallId && { callId: options.toolCallId }), toolName: name, input, text });
          };
          if (other && other.signal === signal) {
            let shared: unknown;
            other.followers.push(async value => {
              shared = value && typeof value === "object" && "analysis" in value
                ? { ...value, analysis: "Same observation as a concurrent read. This is not independent evidence.\n" + value.analysis }
                : value;
              await record(shared);
            });
            await other.task;
            return shared;
          }
          const followers: ((output: unknown) => Promise<void>)[] = [];
          const start = performance.now();
          const run = async () => {
            let release: (() => void) | undefined;
            try {
              release = await acquire(lane, provider, write, signal);
              if (signal?.aborted) throw signal.reason;
              const began = performance.now();
              timing?.("queue", began - start);
              const action = operation && (name === "set_timer" || name === "report_issue_status") ? operation : undefined;
              const output = await execute.call(def, input, action ? { ...options, operationId: `${action.turn}/${name}/${action.position}` } : options);
              if (action && output && typeof output === "object" && !("error" in output)) action.position++;
              if (provider) timing?.("provider", performance.now() - began);
              if (!write && options?.toolCallId && store) {
                const before = performance.now();
                await store.save(name, input, output, options.toolCallId);
                if (provider) timing?.("save", performance.now() - before);
              }
              if (!write) await record(output);
              // The next write may review this whole step. Record each citation before releasing the slot.
              for (const follow of followers) await follow(output);
              return output;
            } finally {
              if (key && inFlight.get(key)?.followers === followers) inFlight.delete(key);
              release?.();
            }
          };
          const task = run();
          if (key) inFlight.set(key, { signal, task, followers });
          return task;
        },
      };
    }
    return gated as T;
  }

  // A write waits for the reads before it, so these have finished when a review in the same step reads them.
  return Object.assign(gateTools, {
    /** Results of the reads that finished in the current step. */
    stepReads: (): ReadResult[] => [...finished],
    /** Call before each step; the earlier steps are already in the step's messages. */
    startStep: () => { finished = []; },
  });
}
