import { test } from "node:test";
import assert from "node:assert/strict";
import { createToolGate } from "./tool-gate.js";

const tick = () => new Promise((r) => setTimeout(r, 5));

function probe() {
  let running = 0;
  let max = 0;
  const log: string[] = [];
  const make = (name: string, ms = 10) => ({
    description: `d-${name}`,
    execute: async (input: unknown) => {
      running++;
      max = Math.max(max, running);
      log.push(`start:${name}`);
      await new Promise((r) => setTimeout(r, ms));
      running--;
      log.push(`end:${name}`);
      return input;
    },
  });
  return { make, log, get max() { return max; }, get running() { return running; } };
}

test("six reads run at most four at once", async () => {
  const p = probe();
  const gate = createToolGate();
  const tools = gate(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`read_${i}`, p.make(`read_${i}`)])));
  const results = await Promise.all(Object.values(tools).map((t, i) => (t as any).execute(i, {})));
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5]);
  assert.equal(p.max, 4);
});

test("a write waits for running reads, runs alone, and blocks later reads", async () => {
  const p = probe();
  const tools = createToolGate()({
    a: p.make("a", 30),
    b: p.make("b", 30),
    save_monitor: p.make("save_monitor", 20),
    c: p.make("c"),
  }) as Record<string, any>;
  await Promise.all([tools.a.execute(1, {}), tools.b.execute(1, {}), tools.save_monitor.execute(1, {}), tools.c.execute(1, {})]);
  const w = p.log.indexOf("start:save_monitor");
  assert.ok(p.log.indexOf("end:a") < w && p.log.indexOf("end:b") < w, "reads end before the write starts");
  assert.ok(p.log.indexOf("end:save_monitor") < p.log.indexOf("start:c"), "a later read waits for the write");
});

test("writes run in call order", async () => {
  const p = probe();
  const tools = createToolGate()({ set_timer: p.make("set_timer"), add_jira_comment: p.make("add_jira_comment") }) as Record<string, any>;
  await Promise.all([tools.set_timer.execute(1, {}), tools.add_jira_comment.execute(1, {})]);
  assert.deepEqual(p.log, ["start:set_timer", "end:set_timer", "start:add_jira_comment", "end:add_jira_comment"]);
});

test("tool properties and the execute arguments pass through", async () => {
  const toModelOutput = () => "x";
  let seen: unknown;
  const tools = createToolGate()({
    lookup: { description: "d", inputSchema: { a: 1 }, toModelOutput, execute: async (i: unknown, o: unknown) => { seen = [i, o]; return "ok"; } },
    client: { description: "no execute" },
  }) as Record<string, any>;
  assert.equal(tools.lookup.description, "d");
  assert.equal(tools.lookup.toModelOutput, toModelOutput);
  const options = { toolCallId: "t1", abortSignal: new AbortController().signal };
  assert.equal(await tools.lookup.execute("in", options), "ok");
  assert.deepEqual(seen, ["in", options]);
  assert.deepEqual(tools.client, { description: "no execute" });
});

test("abort rejects a call that waits in the queue and frees its slot", async () => {
  const p = probe();
  const tools = createToolGate(1)({ a: p.make("a", 30), b: p.make("b") }) as Record<string, any>;
  const ac = new AbortController();
  const first = tools.a.execute(1, {});
  const queued = tools.b.execute(1, { abortSignal: ac.signal });
  await tick();
  ac.abort(new Error("stopped"));
  await assert.rejects(queued, /stopped/);
  await first;
  assert.ok(!p.log.includes("start:b"));
  assert.equal(await tools.b.execute(2, {}), 2, "the gate still works");
});

test("abort reaches a running tool through its options", async () => {
  const ac = new AbortController();
  const tools = createToolGate()({
    slow: { execute: (_: unknown, o: { abortSignal: AbortSignal }) => new Promise((_res, rej) => o.abortSignal.addEventListener("abort", () => rej(new Error("aborted")))) },
  }) as Record<string, any>;
  const run = tools.slow.execute(1, { abortSignal: ac.signal });
  await tick();
  ac.abort();
  await assert.rejects(run, /aborted/);
});

test("the New Relic issue actions are write tools", async () => {
  const { WRITE_TOOLS } = await import("./tool-gate.js");
  assert.ok(WRITE_TOOLS.has("ack_nr_issue") && WRITE_TOOLS.has("close_nr_issue"));
  assert.ok(!WRITE_TOOLS.has("list_nr_issues"));
});

test("the gate lists the reads that finished in the current step, as the model reads them", async () => {
  const gate = createToolGate();
  const tools = gate({
    lookup: { toModelOutput: ({ output }: { output: { n: number } }) => ({ type: "text", value: `n=${output.n}` }), execute: async () => ({ n: 7 }) },
    plain: { execute: async () => ({ a: 1 }) },
    set_timer: { execute: async () => "ok" },
  }) as Record<string, any>;
  gate.startStep();
  await Promise.all([tools.lookup.execute({ q: "x" }, { toolCallId: "1" }), tools.plain.execute("p", {}), tools.set_timer.execute(1, {})]);
  assert.deepEqual(gate.stepReads().sort((a, b) => a.toolName.localeCompare(b.toolName)), [
    { callId: "1", toolName: "lookup", input: { q: "x" }, text: "n=7" },
    { toolName: "plain", input: "p", text: '{"a":1}' },
  ]);
  gate.startStep();
  assert.deepEqual(gate.stepReads(), []);
});

test("concurrent chats and widgets share provider slots, while unrelated providers stay independent", async () => {
  const { providerRead } = await import("./tool-gate.js");
  const provider = {};
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const busy = Array.from({ length: 4 }, () => providerRead(provider, undefined, () => blocked));
  const abort = new AbortController();
  const cancelled = providerRead(provider, abort.signal, async () => assert.fail("cancelled read ran"));
  abort.abort();
  await assert.rejects(cancelled, /abort/i);
  let ran = false;
  const next = providerRead(provider, undefined, async () => { ran = true; });
  await providerRead({}, undefined, async () => assert.equal(ran, false));
  release();
  await Promise.all([...busy, next]);
  assert.equal(ran, true);
});

test("busy provider waiters take no run slots, and independent reads cannot cross a write", async () => {
  const { providerRead } = await import("./tool-gate.js");
  const busy = {}, free = {};
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const occupied = Array.from({ length: 4 }, () => providerRead(busy, undefined, () => held));
  const log: string[] = [];
  const make = (id: string) => ({ execute: () => { log.push(id); } });
  const kit = createToolGate(2, new Map([["a", busy], ["b", free]]))({ a: make("a"), b: make("b"), set_timer: make("write") });
  const calls = [kit.a.execute(), kit.a.execute(), kit.b.execute(), kit.set_timer.execute(), kit.b.execute()];
  await tick();
  assert.deepEqual(log, ["b"]);
  release();
  await Promise.all([...occupied, ...calls]);
  assert.deepEqual(log, ["b", "a", "a", "write", "b"]);
});

test("equivalent pending reads share a single slot but refreshes and changed windows do not", async () => {
  let calls = 0;
  const kit = createToolGate(1, new Map([["execute_nrql", {}]]))({
    execute_nrql: { execute: async (_: unknown) => ({ analysis: String(++calls) }) },
  });
  const read = (options = {}) => kit.execute_nrql.execute({ query: "a", ...options });
  const results = await Promise.all([read(), read({ title: "again" }), read({ shiftWeeks: 1 }), read({ refresh: true })]);
  assert.equal(calls, 3);
  assert.match(results[1].analysis, /Same observation/);
  await read();
  assert.equal(calls, 4);
});

test("a same-step write sees both call IDs for a single shared observation", async () => {
  const gate = createToolGate(1, new Map([["execute_nrql", {}]]));
  const kit = gate({
    execute_nrql: { execute: async (_: unknown, _opts: unknown) => ({ analysis: "one" }) },
    set_timer: { execute: () => gate.stepReads().map(r => r.callId) },
  });
  const read = (toolCallId: string) => kit.execute_nrql.execute({ query: "same" }, { toolCallId });
  const [, , citations] = await Promise.all([read("a"), read("b"), kit.set_timer.execute()]);
  assert.deepEqual(citations, ["a", "b"]);
});
