import { tool, type Tool } from "ai";
import { z } from "zod";
import { isPlainObject } from "@tracer-sh/shared";
import { MAX_RESULT_CHARS } from "../lib/result-format.js";
import type { Observation, ObservationStore } from "../lib/observations.js";
import { toolModelOutput } from "./provider-tool-helpers.js";

const schema = z.object({
  id: z.string().optional().describe("Result ID. Omit to list accessible observations."),
  view: z.enum(["auto", "overview", "full"]).optional(),
  start: z.number().int().positive().optional().describe("First matching row, starting at 1."),
  count: z.number().int().positive().optional().describe("Requested number of rows. Omit for all matching rows."),
  columns: z.array(z.string()).optional(),
  search: z.string().optional().describe("Literal substring of the original JSON row."),
  time: z.object({
    column: z.string(),
    from: z.number(),
    until: z.number(),
    unit: z.enum(["seconds", "milliseconds", "iso"]),
  }).optional().describe("Filter [from, until) in epoch milliseconds. Unit describes the stored column."),
  offset: z.number().int().nonnegative().optional().describe("Character offset within a large JSON row returned by this tool."),
  pageChars: z.number().int().positive().optional().describe("Approximate page budget in characters. Increase or decrease to fit the model context."),
});
type Selection = z.infer<typeof schema>;

export function selectObservation(data: Observation, selection: Selection): string {
  const { id, view = "auto", columns, search, time, start = 1, count, offset = 0 } = selection;
  const all = Array.isArray(data.rows) ? data.rows : [data.rows];
  const matches = all.filter(row => {
    if (search && !JSON.stringify(row).includes(search)) return false;
    if (!time) return true;
    if (!isPlainObject(row) || !Object.hasOwn(row, time.column)) return false;
    const raw = row[time.column];
    if (raw == null || raw === "") return false;
    const at = time.unit === "iso" ? Date.parse(String(raw)) : Number(raw) * (time.unit === "seconds" ? 1000 : 1);
    return at >= time.from && at < time.until;
  });
  const header = `Result ${id} · ${data.coverage} · observed ${new Date(data.observedAt).toISOString()} · ${matches.length} matching saved rows`;
  if (view === "overview") {
    const keys = new Set(matches.flatMap(r => isPlainObject(r) ? Object.keys(r) : []));
    return `${header}\nOverview only. Columns ${JSON.stringify([...keys])}. Use full or request a range for values.\nQuery ${JSON.stringify(data.query)}`;
  }
  const limit = selection.pageChars ?? (view === "full" ? MAX_RESULT_CHARS * 4 : MAX_RESULT_CHARS);
  const lines: string[] = [];
  let chars = 0;
  let next = "";
  const end = Math.min(matches.length, start - 1 + (count ?? matches.length));
  for (let i = start - 1; i < end; i++) {
    const row = matches[i];
    const value = columns && isPlainObject(row) ? Object.fromEntries(columns.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]])) : row;
    const line = JSON.stringify(value);
    const from = i === start - 1 ? offset : 0;
    if (from >= line.length) return header + "\nOffset outside this row.";
    if (chars + line.length - from > limit && lines.length) {
      next = `start=${i + 1}`;
      break;
    }
    lines.push(line.slice(from, from + limit));
    chars += line.length - from + 1;
    if (line.length - from > limit) {
      next = `start=${i + 1}, offset=${from + limit} (partial JSON row)`;
      break;
    }
  }
  if (!next && end < matches.length) next = `start=${end + 1}`;
  const range = lines.length ? `showing ${start}–${start + lines.length - 1}` : "no rows in requested range";
  return [header, range + (offset ? ` from character ${offset}` : "") + (next ? `. Continue with the same filters and ${next}.` : ""), ...lines].join("\n");
}

export function readResultTool(originals: Map<string, string>, store?: ObservationStore): Tool<Selection, string | { savedResult: string } | { preview: string } | { error: string }> {
  // The agent sees the requested rows. Checkpoints and public events carry only a receipt.
  const bodies = new WeakMap<object, string>();
  const render = async (args: Selection) => {
    if (!args.id) {
      const list = await store?.list() ?? [];
      if (!args.start && !args.count && !args.search && !args.pageChars && JSON.stringify(list).length <= MAX_RESULT_CHARS) return JSON.stringify(list);
      return selectObservation({ rows: list, observedAt: Date.now(), coverage: "Saved result index", query: null }, { ...args, id: "index" });
    }
    const saved = await store?.get(args.id);
    return saved ? selectObservation(saved, args) : undefined;
  };
  return tool({
    description: "Read saved evidence without a new provider request. Auto shows exact rows in pages of about 30,000 characters. Choose full for 120,000 characters or override pageChars on either view. Choose overview for scope, or select rows, columns, a time range or text matches. Follow continuations. A preview cannot establish absence.",
    inputSchema: schema,
    execute: async (args) => {
      const text = await render(args);
      if (text !== undefined) {
        const receipt = { savedResult: args.id ?? "index" };
        bodies.set(receipt, text);
        return receipt;
      }
      if (args.id && store?.known(args.id)) return { error: "Saved observation unavailable." };
      const old = args.id && originals.get(args.id);
      if (old) return store ? { preview: old } : old;
      return { error: "No result with that id." };
    },
    toModelOutput: ({ input, output }) => {
      if (typeof output === "object" && "savedResult" in output) {
        const cached = bodies.get(output);
        return cached !== undefined ? toolModelOutput({ analysis: cached }) :
          render(input).then(text => toolModelOutput(text === undefined ? { error: "Saved observation unavailable." } : { analysis: text }));
      }
      if (typeof output === "object" && "preview" in output) return toolModelOutput({ analysis: "Historical preview only. Original unavailable.\n" + output.preview });
      return toolModelOutput(output);
    },
  });
}
